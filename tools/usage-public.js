'use strict';
// Builds the public download stats document from GitHub Releases.
// Usage: node tools/usage-public.js <outJson>   (GITHUB_REPOSITORY + GITHUB_TOKEN optional)
// Public data only: release asset download counts. No tokens, no user data.

const fs = require('fs');
const path = require('path');

const REPO = process.env.GITHUB_REPOSITORY || 'ayanalam21/claude-auto-switcher';
const TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';

function assetKind(name) {
  const n = String(name || '').toLowerCase();
  if (n.endsWith('.zip')) return n.includes('-lite') ? 'lite' : 'full';
  if (n.endsWith('.sha256')) return 'checksum';
  return 'other';
}

async function fetchReleases(repo, token) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'claude-switcher-usage', 'X-GitHub-Api-Version': '2022-11-28' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const out = [];
  for (let page = 1; page <= 5; page++) {
    const r = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=100&page=${page}`, { headers });
    if (!r.ok) throw new Error('GitHub releases ' + r.status);
    const list = await r.json();
    if (!Array.isArray(list) || !list.length) break;
    out.push(...list);
    if (list.length < 100) break;
  }
  return out;
}

function summarize(repo, releases) {
  const rows = [];
  let total = 0;
  let totalFull = 0;
  let totalLite = 0;
  let latest = '';
  for (const rel of releases) {
    if (!rel || rel.draft) continue;
    const assets = [];
    let relTotal = 0;
    for (const a of rel.assets || []) {
      const kind = assetKind(a.name);
      const downloads = Number(a.download_count) || 0;
      assets.push({ name: a.name, kind, downloads, size: Number(a.size) || 0 });
      if (kind === 'checksum') continue;
      relTotal += downloads;
      total += downloads;
      if (kind === 'full') totalFull += downloads;
      if (kind === 'lite') totalLite += downloads;
    }
    if (!latest && rel.prerelease !== true) latest = rel.tag_name || rel.name || '';
    rows.push({
      tag: rel.tag_name || rel.name || '',
      name: rel.name || rel.tag_name || '',
      publishedAt: rel.published_at || rel.created_at || '',
      prerelease: !!rel.prerelease,
      downloads: relTotal,
      assets,
    });
  }
  rows.sort((a, b) => String(b.publishedAt).localeCompare(String(a.publishedAt)));
  return {
    repo,
    generatedAt: new Date().toISOString(),
    latestVersion: latest,
    totalDownloads: total,
    totalFull,
    totalLite,
    releases: rows,
  };
}

async function main() {
  const outPath = path.resolve(process.argv[2] || path.join(__dirname, '..', 'docs', 'usage.json'));
  const releases = await fetchReleases(REPO, TOKEN);
  const doc = summarize(REPO, releases);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(doc, null, 2) + '\n');
  console.log(`usage: ${doc.totalDownloads} downloads (${doc.totalFull} full, ${doc.totalLite} lite) across ${doc.releases.length} releases -> ${outPath}`);
}

if (require.main === module) {
  main().catch((e) => { console.error('usage-public failed:', e.message); process.exit(1); });
}

module.exports = { summarize, assetKind };
