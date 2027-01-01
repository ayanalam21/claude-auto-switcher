'use strict';
// Offline checks for the GitHub-backed usage visibility pieces.
// Run: node test/usage-check.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const pub = require('../tools/usage-public');
const owner = require('../tools/usage-owner');

const fixture = [
  { tag_name: 'v2.5.0', name: 'v2.5.0', published_at: '2026-12-30T10:00:00Z', draft: false, prerelease: false,
    assets: [
      { name: 'Claude Switcher 2.5.0.zip', size: 39000000, download_count: 12 },
      { name: 'Claude Switcher 2.5.0-lite.zip', size: 1200000, download_count: 4 },
      { name: 'Claude Switcher 2.5.0.zip.sha256', size: 64, download_count: 99 },
    ] },
  { tag_name: 'v2.4.6', name: 'v2.4.6', published_at: '2026-12-20T10:00:00Z', draft: false, prerelease: false,
    assets: [{ name: 'Claude Switcher 2.4.6.zip', size: 37000000, download_count: 30 }] },
  { tag_name: 'v9.9.9-draft', name: 'draft', published_at: '2026-12-31T10:00:00Z', draft: true, prerelease: false, assets: [{ name: 'x.zip', download_count: 500 }] },
];

const doc = pub.summarize('ayanalam21/claude-auto-switcher', fixture);
assert.strictEqual(doc.totalDownloads, 46, 'total excludes checksums and drafts');
assert.strictEqual(doc.totalFull, 42, 'full builds counted');
assert.strictEqual(doc.totalLite, 4, 'lite builds counted');
assert.strictEqual(doc.latestVersion, 'v2.5.0', 'latest non-prerelease tag reported');
assert.strictEqual(doc.releases.length, 2, 'drafts hidden');
assert.strictEqual(doc.releases[0].assets.find((a) => a.kind === 'checksum').downloads, 99, 'checksum rows kept for transparency');
assert(!/token|authorization/i.test(JSON.stringify(doc)), 'public document carries no secrets');

const snap1 = owner.snapshot({ assets: { 'v2.5.0|Claude Switcher 2.5.0.zip': 12, 'v2.5.0|Claude Switcher 2.5.0-lite.zip': 4, 'v2.5.0|Claude Switcher 2.5.0.zip.sha256': 99, 'v2.4.6|Claude Switcher 2.4.6.zip': 30 } }, doc);
assert.strictEqual(snap1.deltaTotal, 0, 'first snapshot has no delta');
const laterFixture = JSON.parse(JSON.stringify(fixture));
laterFixture[0].assets[0].download_count = 15;
laterFixture[0].assets[1].download_count = 5;
const laterDoc = pub.summarize('ayanalam21/claude-auto-switcher', laterFixture);
const snap2 = owner.snapshot({ assets: snap1.assets }, laterDoc);
assert.strictEqual(snap2.deltaTotal, 4, 'new downloads since last check summed');
assert.deepStrictEqual(snap2.deltas.map((d) => d.delta).sort(), [1, 3], 'per-asset deltas reported');

const root = path.join(__dirname, '..');
const page = fs.readFileSync(path.join(root, 'docs', 'usage.html'), 'utf8');
assert(/fetch\('\.\/usage\.json'/.test(page), 'public page loads usage.json');
assert(!/traffic\/clones|GITHUB_TOKEN|github_pat_/i.test(page), 'public page has no private traffic logic or tokens');
const wf = fs.readFileSync(path.join(root, '.github', 'workflows', 'usage.yml'), 'utf8');
assert(/tools\/usage-public\.js docs\/usage\.json/.test(wf), 'workflow refreshes public stats');
assert(/deploy-pages/.test(wf), 'workflow deploys the public page');
assert(/permissions:\s*\n\s*contents: write\s*\n\s*pages: write/.test(wf), 'workflow permissions are explicit');
const ownerSrc = fs.readFileSync(path.join(root, 'tools', 'usage-owner.js'), 'utf8');
assert(/traffic\/views/.test(ownerSrc) && /traffic\/clones/.test(ownerSrc), 'owner tool reads private traffic');
assert(/usage-owner\.html/.test(ownerSrc) && !/docs\/usage-owner/.test(ownerSrc), 'owner dashboard is written locally, never to docs/');
const mainSrc = fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8');
assert(/url\.pathname === '\/api\/usage'/.test(mainSrc), 'app exposes public usage endpoint');
assert(/raw\.githubusercontent\.com/.test(mainSrc) && /api\.github\.com\/repos/.test(mainSrc), 'usage endpoint uses public GitHub data with a Releases fallback');
assert(!/traffic\/clones[\s\S]{0,200}api\/usage/.test(mainSrc), 'app never calls private traffic endpoints');
const uiSrc = fs.readFileSync(path.join(root, 'src', 'ui.html'), 'utf8');
assert(/id="sUsageText"/.test(uiSrc) && /loadUsage\(\)/.test(uiSrc) && /'\/api\/usage'/.test(uiSrc), 'settings shows public download stats');
assert(!/usage-owner\.html/.test(uiSrc), 'owner dashboard is never linked from the app UI');

console.log('USAGE CHECK OK');
