'use strict';
// Owner-only usage dashboard for Claude Switcher.
// Pulls GitHub's private repository traffic data plus release download counts
// using a token that only the repository owner has. Anyone without push access
// gets 403 from the traffic endpoints, so this data never becomes public.
//
// Usage:
//   set GITHUB_TOKEN=ghp_...           (fine-grained PAT: repo + read traffic)
//   node tools/usage-owner.js          -> writes usage-owner.html and prints a summary
//   node tools/usage-owner.js --open   -> also opens the dashboard in the browser
//
// Public download counts are produced separately by tools/usage-public.js.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const presence = require('../src/presence');

const REPO = process.env.SWITCHER_REPO || process.env.GITHUB_REPOSITORY || 'ayanalam21/claude-auto-switcher';
const TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
const DATA_DIR = process.env.SWITCHER_DATA_DIR || path.join(process.env.LOCALAPPDATA || os.homedir(), 'ClaudeSwitcher');
const STATE_FILE = path.join(DATA_DIR, 'usage-owner-state.json');
const OUT_HTML = path.join(DATA_DIR, 'usage-owner.html');

function headers(token) {
  return {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'claude-switcher-owner-usage',
    'X-GitHub-Api-Version': '2022-11-28',
    Authorization: 'Bearer ' + token,
  };
}

async function api(url, token, allowFail) {
  const r = await fetch(url, { headers: headers(token) });
  if (!r.ok) {
    if (allowFail && (r.status === 403 || r.status === 404)) return { __error: r.status };
    throw new Error(`GitHub ${r.status} for ${url.replace('https://api.github.com', '')}`);
  }
  return r.json();
}

async function gather(repo, token) {
  const base = 'https://api.github.com/repos/' + repo;
  const releases = [];
  for (let page = 1; page <= 5; page++) {
    const list = await api(`${base}/releases?per_page=100&page=${page}`, token);
    if (!Array.isArray(list) || !list.length) break;
    releases.push(...list);
    if (list.length < 100) break;
  }
  const [repoInfo, views, clones, referrers, paths] = await Promise.all([
    api(base, token),
    api(`${base}/traffic/views?per=day`, token, true),
    api(`${base}/traffic/clones?per=day`, token, true),
    api(`${base}/traffic/popular/referrers`, token, true),
    api(`${base}/traffic/popular/paths`, token, true),
  ]);
  const rows = [];
  let totalDownloads = 0, totalFull = 0, totalLite = 0;
  for (const rel of releases) {
    if (!rel || rel.draft) continue;
    const assets = [];
    let relTotal = 0;
    for (const a of rel.assets || []) {
      const n = String(a.name || '').toLowerCase();
      const kind = n.endsWith('.zip') ? (n.includes('-lite') ? 'lite' : 'full') : n.endsWith('.sha256') ? 'checksum' : 'other';
      const d = Number(a.download_count) || 0;
      assets.push({ name: a.name, kind, downloads: d, size: Number(a.size) || 0 });
      if (kind !== 'checksum') { relTotal += d; totalDownloads += d; if (kind === 'full') totalFull += d; if (kind === 'lite') totalLite += d; }
    }
    rows.push({ tag: rel.tag_name || '', name: rel.name || rel.tag_name || '', publishedAt: rel.published_at || rel.created_at || '', prerelease: !!rel.prerelease, downloads: relTotal, assets });
  }
  rows.sort((a, b) => String(b.publishedAt).localeCompare(String(a.publishedAt)));
  return {
    repo,
    fetchedAt: new Date().toISOString(),
    repoInfo: { stars: repoInfo.stargazers_count || 0, forks: repoInfo.forks_count || 0, watchers: repoInfo.subscribers_count || 0, openIssues: repoInfo.open_issues_count || 0 },
    privateTrafficAvailable: !(views && views.__error) && !(clones && clones.__error),
    views: views && views.__error ? null : views,
    clones: clones && clones.__error ? null : clones,
    referrers: Array.isArray(referrers) ? referrers : [],
    paths: Array.isArray(paths) ? paths : [],
    totals: { downloads: totalDownloads, full: totalFull, lite: totalLite },
    releases: rows,
  };
}

function snapshot(state, doc) {
  const byAsset = {};
  for (const r of doc.releases) for (const a of r.assets) byAsset[r.tag + '|' + a.name] = a.downloads;
  const prev = state && state.assets ? state.assets : null;
  let deltaTotal = 0;
  const deltas = [];
  if (prev) {
    for (const key of Object.keys(byAsset)) {
      const d = byAsset[key] - (prev[key] || 0);
      if (d > 0) { deltaTotal += d; deltas.push({ key, delta: d }); }
    }
  }
  return { assets: byAsset, deltaTotal, deltas };
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmt(n) { return (Number(n) || 0).toLocaleString('en-US'); }
function fmtDate(s) { if (!s) return ''; const d = new Date(s); return isNaN(d) ? '' : d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); }

function renderHtml(doc, delta, publicUrl, presenceDoc) {
  const views = doc.views && Array.isArray(doc.views.views) ? doc.views.views : [];
  const clones = doc.clones && Array.isArray(doc.clones.clones) ? doc.clones.clones : [];
  const online = presenceDoc && Array.isArray(presenceDoc.online) ? presenceDoc.online : [];
  const secAgo = (ts) => Math.max(0, Math.round((Date.now() - Number(ts || 0)) / 1000));
  const onlineHtml = online.length ? online.map((u) => `<div class="asset"><span>${esc(u.name)} <span class="u">· v${esc(u.version || '?')} · ${esc(u.os || '?')}/${esc(u.arch || '?')}</span></span><b>${secAgo(u.ts)}s ago</b></div>`).join('') : '<div class="empty">No heartbeats in the last 150 seconds. Installs with live activity on send one every minute.</div>';
  const presenceNote = presenceDoc && !presenceDoc.ok ? `<div class="empty">Presence relay unreachable: ${esc(presenceDoc.error || 'unknown error')}</div>` : '';
  const bars = (series, key, color) => {
    if (!series.length) return '<div class="empty">No data returned.</div>';
    const max = Math.max(1, ...series.map((x) => Number(x[key]) || 0));
    return '<div class="spark">' + series.map((x) => {
      const v = Number(x[key]) || 0;
      const h = Math.max(2, Math.round((v / max) * 64));
      return `<i title="${esc(x.timestamp)}: ${v}" style="height:${h}px;background:${color}"></i>`;
    }).join('') + '</div>';
  };
  const rowsHtml = doc.releases.map((r) => `
    <div class="rel">
      <div class="rel-top"><strong>${esc(r.name || r.tag)}</strong><span class="tag">${esc(r.tag)}</span>${r.prerelease ? '<span class="pre">pre</span>' : ''}<span class="date">${esc(fmtDate(r.publishedAt))}</span></div>
      ${r.assets.filter((a) => a.kind !== 'checksum').map((a) => `<div class="asset"><span>${a.kind === 'lite' ? 'Lite' : a.kind === 'full' ? 'Full' : 'File'} · ${esc(a.name)}</span><b>${fmt(a.downloads)}</b></div>`).join('')}
    </div>`).join('');
  const refsHtml = doc.referrers.length ? doc.referrers.map((r) => `<div class="asset"><span>${esc(r.referrer)}</span><b>${fmt(r.count)} <span class="u">(${fmt(r.uniques)} unique)</span></b></div>`).join('') : '<div class="empty">No referrer data.</div>';
  const pathsHtml = doc.paths.length ? doc.paths.map((p) => `<div class="asset"><span class="mono">${esc(p.path)}</span><b>${fmt(p.count)} <span class="u">(${fmt(p.uniques)} unique)</span></b></div>`).join('') : '<div class="empty">No path data.</div>';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Claude Switcher — Owner usage</title>
<style>
:root{color-scheme:dark;--bg:#121211;--panel:#1b1a18;--panel2:#242321;--line:rgba(255,255,255,.09);--ink:#f2f0e8;--muted:#b6b3aa;--faint:#8a877f;--coral:#e07a54}
*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse 70% 40% at 50% -10%,rgba(224,122,84,.16),transparent 70%),var(--bg);color:var(--ink);font:14px/1.55 "Segoe UI",system-ui,sans-serif}
.wrap{max-width:1000px;margin:0 auto;padding:38px 20px 60px}
header{display:flex;align-items:center;gap:12px;margin-bottom:8px}
.lock{width:34px;height:34px;border-radius:10px;background:#2b2926;display:grid;place-items:center;border:1px solid var(--line)}
h1{font-size:21px;margin:0}.sub{color:var(--muted);font-size:12.5px;margin:2px 0 24px}
.cards{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:20px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:15px}
.k{color:var(--faint);font-size:11px;letter-spacing:.06em;text-transform:uppercase}.v{font-size:24px;font-weight:650;margin-top:3px;font-variant-numeric:tabular-nums}.n{color:var(--muted);font-size:11.5px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-bottom:14px}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:14px;overflow:hidden;margin-bottom:14px}
.ph{padding:12px 16px;border-bottom:1px solid var(--line);font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);font-weight:600;display:flex;justify-content:space-between;align-items:center}
.spark{display:flex;align-items:flex-end;gap:3px;height:72px;padding:14px 16px 4px}
.spark i{flex:1;border-radius:2px;min-width:3px;opacity:.85}
.rel{padding:12px 16px;border-bottom:1px solid var(--line)}.rel:last-child{border-bottom:0}
.rel-top{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.tag{font-size:11px;color:var(--muted);background:var(--panel2);border:1px solid var(--line);border-radius:99px;padding:1px 8px}
.pre{font-size:11px;color:#e0b98a;background:rgba(224,185,138,.1);border-radius:99px;padding:1px 8px}.date{margin-left:auto;color:var(--faint);font-size:12px}
.asset{display:flex;justify-content:space-between;gap:12px;padding:6px 16px;font-size:12.5px;color:var(--muted);border-top:1px solid rgba(255,255,255,.04)}.asset b{color:var(--ink);font-variant-numeric:tabular-nums}.asset .u{color:var(--faint);font-weight:400}
.rel .asset{padding:5px 0 0;border:0}.mono{font-family:Consolas,monospace}
.empty{padding:16px;color:var(--muted);font-size:12.5px}
.note{color:var(--faint);font-size:12px;margin-top:18px;line-height:1.6}
.note code{background:var(--panel2);padding:1px 6px;border-radius:5px;color:var(--muted)}
@media(max-width:760px){.cards{grid-template-columns:repeat(2,1fr)}.grid{grid-template-columns:1fr}}
</style></head><body><div class="wrap">
<header><div class="lock">🔒</div><div><h1>Owner usage — ${esc(doc.repo)}</h1></div></header>
<div class="sub">Private dashboard, generated locally at ${esc(fmtDate(doc.fetchedAt))}. Never published; requires your GitHub token.</div>
<div class="cards">
  <div class="card"><div class="k">Total downloads</div><div class="v">${fmt(doc.totals.downloads)}</div><div class="n">${fmt(doc.totals.full)} full · ${fmt(doc.totals.lite)} lite</div></div>
  <div class="card"><div class="k">New since last check</div><div class="v">${delta ? '+' + fmt(delta.deltaTotal) : '—'}</div><div class="n">${delta ? (delta.deltas.length ? esc(delta.deltas.slice(0, 3).map((d) => d.key.split('|')[0] + ' ×' + d.delta).join(', ')) : 'no change') : 'first snapshot saved'}</div></div>
  <div class="card"><div class="k">Unique cloners (14d)</div><div class="v">${doc.clones ? fmt(doc.clones.uniques) : '—'}</div><div class="n">${doc.clones ? fmt(doc.clones.count) + ' clones' : 'traffic API needs push access'}</div></div>
  <div class="card"><div class="k">Unique visitors (14d)</div><div class="v">${doc.views ? fmt(doc.views.uniques) : '—'}</div><div class="n">${doc.views ? fmt(doc.views.count) + ' views' : 'traffic API needs push access'}</div></div>
</div>
<div class="panel"><div class="ph">Active right now <span>${online.length} online · last 150 seconds</span></div>${presenceNote}${onlineHtml}</div>
<div class="grid">
  <div class="panel"><div class="ph">Repository views <span>last 14 days</span></div>${bars(views, 'count', '#e07a54')}</div>
  <div class="panel"><div class="ph">Repository clones <span>last 14 days</span></div>${bars(clones, 'count', '#8fbb98')}</div>
</div>
<div class="panel"><div class="ph">Downloads by release</div>${rowsHtml || '<div class="empty">No releases yet.</div>'}</div>
<div class="grid">
  <div class="panel"><div class="ph">Referrers</div>${refsHtml}</div>
  <div class="panel"><div class="ph">Popular paths</div>${pathsHtml}</div>
</div>
<div class="note">
  “New since last check” compares download counts with the previous run of this tool (<code>${esc(STATE_FILE)}</code>).<br>
  GitHub traffic covers the last 14 days and updates a few times per day; it is only visible to the repository owner.<br>
  Public page (download counts only): ${publicUrl ? `<a href="${esc(publicUrl)}" style="color:var(--muted)">${esc(publicUrl)}</a>` : '<code>docs/usage.html</code>'} · Repo: <code>${esc(doc.repo)}</code>
</div>
</div></body></html>`;
}

async function main() {
  if (!TOKEN) {
    console.error('Missing GITHUB_TOKEN (or GH_TOKEN). Create a fine-grained token for this repo with read access to Contents and Administration/Traffic, then run again.');
    process.exit(2);
  }
  const doc = await gather(REPO, TOKEN);
  let presenceDoc = null;
  if (!process.argv.includes('--no-presence')) {
    presenceDoc = await presence.fetchPresence({});
  }
  let state = null;
  try { state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { state = null; }
  const snap = snapshot(state, doc);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify({ at: doc.fetchedAt, assets: snap.assets }, null, 2));
  const publicUrl = `https://${REPO.split('/')[0].toLowerCase()}.github.io/${REPO.split('/')[1]}/usage.html`;
  fs.writeFileSync(OUT_HTML, renderHtml(doc, state ? snap : null, publicUrl, presenceDoc), 'utf8');
  console.log(`Owner usage for ${doc.repo}`);
  console.log(`  downloads: ${fmt(doc.totals.downloads)} (${fmt(doc.totals.full)} full, ${fmt(doc.totals.lite)} lite)`);
  if (state) console.log(`  new since last check: +${fmt(snap.deltaTotal)}`);
  if (doc.clones) console.log(`  clones 14d: ${fmt(doc.clones.count)} (${fmt(doc.clones.uniques)} unique)`);
  if (doc.views) console.log(`  views 14d: ${fmt(doc.views.count)} (${fmt(doc.views.uniques)} unique)`);
  if (presenceDoc && presenceDoc.ok) {
    console.log(`  online now: ${presenceDoc.online.length}`);
    for (const u of presenceDoc.online) console.log(`    ${u.name} · v${u.version || '?'} · ${u.os}/${u.arch}`);
  } else if (presenceDoc) console.log(`  presence relay unavailable: ${presenceDoc.error || 'unknown error'}`);
  if (!doc.privateTrafficAvailable) console.log('  traffic API unavailable: token needs push access to this repository (it is owner-only data).');
  console.log(`  dashboard: ${OUT_HTML}`);
  if (process.argv.includes('--open')) {
    try { execFileSync('cmd', ['/c', 'start', '', OUT_HTML], { windowsHide: true }); } catch { /* ignore */ }
  }
}

if (require.main === module) {
  main().catch((e) => { console.error('usage-owner failed:', e.message); process.exit(1); });
}

module.exports = { gather, snapshot, renderHtml };
