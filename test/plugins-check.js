'use strict';
// Offline check for the Plugins page: GitHub/URL marketplaces, inline and
// markdown command files, workflow packs, markdown import, and the REST routes.
// Run: node test/plugins-check.js
//
// GitHub is faked by swapping global fetch for the test process (the module
// calls global fetch at request time). A local HTTP server plays GitHub and a
// plain marketplace host so nothing leaves the machine.

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');

const UNIT_DATA = path.join(os.tmpdir(), 'switcher-plug-unit-' + Date.now());
process.env.SWITCHER_DATA_DIR = UNIT_DATA;
const ROOT = path.join(__dirname, '..');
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

// ---- fixtures served over local HTTP ----
const MANIFEST = {
  name: 'Local Market',
  owner: { name: 'Tester' },
  description: 'Local test market',
  plugins: [
    {
      name: 'Inline Pack',
      description: 'Inline commands',
      version: '1.0.0',
      category: 'Workflows',
      commands: [
        { name: 'Plan', command: 'plan', description: 'Make a plan', prompt: 'Plan this:\n{{args}}' },
        { name: 'Sketch', command: 'sketch', description: 'Sketch an idea', prompt: 'Sketch an idea about {{args}}' },
      ],
    },
    { name: 'Taken Pack', description: 'Collides on /taken', commands: [{ name: 'Taken', command: 'taken', prompt: 'x' }] },
  ],
};
// v2 adds a plugin so refresh has something new to show.
const MANIFEST_V2 = {
  ...MANIFEST,
  name: 'Local Market v2',
  plugins: [
    ...MANIFEST.plugins,
    { name: 'Second Pack', description: 'Fresh bundle', version: '2.0.0', category: 'Writing', commands: [{ name: 'Polish', command: 'polish', prompt: 'Polish: {{args}}' }] },
  ],
};
const GH_MANIFEST = {
  name: 'Acme Tools',
  owner: { name: 'Acme' },
  description: 'Plugins from Acme',
  plugins: [
    { name: 'Reviewer', description: 'Review helpers', version: '0.3.0', category: 'Developer tools', source: './plugins/reviewer' },
    { name: 'Broken Source', description: 'No commands folder', source: './plugins/missing' },
  ],
};
const GH_FILES = {
  'plugins/reviewer/commands/check.md': '---\nname: Check thing\ndescription: Checks a change\n---\nCheck this:\n$ARGUMENTS',
  'plugins/reviewer/commands/audit.md': '---\nname: Security audit\ndescription: Audits dependencies\n---\nAudit the dependencies of $ARGUMENTS',
  'plugins/reviewer/commands/readme.txt': 'not markdown',
};

function startFixtureServer(state) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    state.hits.push(u.pathname + u.search);
    const p = u.pathname;
    const send = (code, body, type) => { res.writeHead(code, { 'Content-Type': type || 'application/json' }); res.end(body); };
    if (p === '/marketplace.json') return send(200, JSON.stringify(state.v2 ? MANIFEST_V2 : MANIFEST));
    if (p === '/bad-json') return send(200, '<html>not json</html>', 'text/html');
    if (p === '/gh/.claude-plugin/marketplace.json') return send(200, JSON.stringify(GH_MANIFEST));
    if (p === '/gh/plugins/reviewer/commands') {
      if (state.missingListing) return send(404, '{}');
      return send(200, JSON.stringify([
        { name: 'check.md', type: 'file' },
        { name: 'audit.md', type: 'file' },
        { name: 'readme.txt', type: 'file' },
        { name: 'nested', type: 'dir' },
      ]));
    }
    const gh = /^\/gh\/plugins\/reviewer\/commands\/(.+)$/.exec(p);
    if (gh && Object.prototype.hasOwnProperty.call(GH_FILES, 'plugins/reviewer/commands/' + decodeURIComponent(gh[1]))) {
      return send(200, GH_FILES['plugins/reviewer/commands/' + decodeURIComponent(gh[1])], 'text/markdown');
    }
    if (p === '/sub/.claude-plugin/marketplace.json') return send(200, JSON.stringify(GH_MANIFEST));
    if (p === '/sub/plugins/reviewer/commands') {
      return send(200, JSON.stringify([{ name: 'check.md', type: 'file' }]));
    }
    if (p === '/sub/plugins/reviewer/commands/check.md') return send(200, GH_FILES['plugins/reviewer/commands/check.md'], 'text/markdown');
    return send(404, '{}');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, state })));
}

// ---- module unit checks ----
async function unitChecks() {
  console.log('== module unit checks ==');
  store.ensureDirs();
  let err = null;
  try { connectors.addPlugin({ command: 'taken', prompt: 'local taken' }); } catch (e) { err = e; }
  check('setup: local /taken plugin exists', !err);

  // parseRepoInput
  const p1 = connectors.parseRepoInput('acme/tools');
  check('repo: bare owner/repo', p1.owner === 'acme' && p1.repo === 'tools' && p1.branch === '' && p1.subpath === '', p1);
  const p2 = connectors.parseRepoInput('https://github.com/acme/tools.git');
  check('repo: https URL with .git suffix', p2.owner === 'acme' && p2.repo === 'tools', p2);
  const p3 = connectors.parseRepoInput('https://github.com/acme/tools/tree/dev/pkgs/market');
  check('repo: /tree/<branch>/<subpath>', p3.owner === 'acme' && p3.repo === 'tools' && p3.branch === 'dev' && p3.subpath === 'pkgs/market', p3);
  err = null;
  try { connectors.parseRepoInput('https://gitlab.com/acme/tools'); } catch (e) { err = e; }
  check('repo: rejects non-GitHub hosts', !!err && /GitHub/i.test(err.message), err && err.message);
  err = null;
  try { connectors.parseRepoInput('https://user:pw@github.com/acme/tools'); } catch (e) { err = e; }
  check('repo: rejects credentials in URL', !!err && /username|password/i.test(err.message), err && err.message);
  err = null;
  try { connectors.parseRepoInput(''); } catch (e) { err = e; }
  check('repo: rejects empty input', !!err, err && err.message);

  // markdown import
  const imported = connectors.importPluginMarkdown({
    fileName: 'standup.md',
    content: '---\nname: Standup Summary\ndescription: Summarise the day\n---\nSummarise:\n$ARGUMENTS',
  });
  check('import: reads front matter name + description', imported.name === 'Standup Summary' && imported.description === 'Summarise the day' && imported.command === 'standup', imported);
  check('import: converts $ARGUMENTS to {{args}}', imported.prompt.includes('{{args}}') && !imported.prompt.includes('$ARGUMENTS'), imported.prompt);
  check('import: imported plugin expands', (connectors.expandPluginCommand('/standup notes') || {}).prompt === 'Summarise:\nnotes', connectors.expandPluginCommand('/standup notes'));
  const noFm = connectors.importPluginMarkdown({ fileName: 'release-notes.md', content: 'Write release notes for the thread.' });
  check('import: body-only file takes command from the filename', noFm.command === 'release-notes' && noFm.category === 'Imported' && noFm.prompt === 'Write release notes for the thread.', noFm);
  err = null;
  try { connectors.importPluginMarkdown({ fileName: 'empty.md', content: '   ' }); } catch (e) { err = e; }
  check('import: empty file rejected', !!err, err && err.message);

  // popular plugins catalog
  const pops = connectors.listPopularPlugins();
  check('popular: catalog lists single-command plugins, none installed yet', pops.length >= 6 && pops.every((p) => p.id && p.command && p.installed === false), pops.map((p) => p.id));
  const pc = connectors.installPopularPlugin('pp-commit');
  check('popular: install adds the slash plugin', pc.ok && pc.added === 1 && pc.commands[0] === 'commit' && connectors.publicPlugins().some((p) => p.command === 'commit' && p.category === 'Developer tools'), pc);
  check('popular: catalog marks it installed', connectors.listPopularPlugins().find((p) => p.id === 'pp-commit').installed === true);
  const pc2 = connectors.installPopularPlugin('pp-commit');
  check('popular: second install is a no-op', pc2.added === 0 && pc2.alreadyInstalled === true, pc2);
  err = null;
  try { connectors.installPopularPlugin('pp-nope'); } catch (e) { err = e; }
  check('popular: unknown catalog id -> 404', !!err && err.status === 404, err && err.message);
  connectors.addPlugin({ command: 'sql', prompt: 'my own sql prompt' });
  err = null;
  try { connectors.installPopularPlugin('pp-sql'); } catch (e) { err = e; }
  check('popular: command clash rejected, local plugin kept', !!err && /already uses \/sql/.test(err.message) && (connectors.expandPluginCommand('/sql x') || {}).prompt.startsWith('my own sql prompt'), err && err.message);

  // workflows
  const wfs = connectors.listWorkflows();
  check('workflows: catalogue lists packs with commands', wfs.length >= 4 && wfs.every((w) => w.id && w.commands.length >= 1), wfs.map((w) => w.id));
  const rel = connectors.installWorkflow('wf-release', {});
  check('workflows: install adds the command', rel.ok && rel.added === 1 && rel.commands[0] === 'changelog', rel);
  const rel2 = connectors.installWorkflow('wf-release', {});
  check('workflows: second install is a no-op', rel2.added === 0 && rel2.skipped.length === 1 && rel2.skipped[0] === 'changelog', rel2);
  check('workflows: installed command expands', (connectors.expandPluginCommand('/changelog') || {}).prompt.includes('changelog'), connectors.expandPluginCommand('/changelog'));
  err = null;
  try { connectors.installWorkflow('wf-nope', {}); } catch (e) { err = e; }
  check('workflows: unknown workflow -> 404', !!err && err.status === 404, err && err.message);
  check('workflows: catalogue marks installed commands', connectors.listWorkflows().find((w) => w.id === 'wf-release').commands.every((c) => c.installed === true));

  // direct-URL marketplace
  const fixture = await startFixtureServer({ hits: [] });
  const base = 'http://127.0.0.1:' + fixture.port;
  const m1 = await connectors.addMarketplace({ url: base + '/marketplace.json' });
  check('market: direct URL loads name, owner, description', m1.name === 'Local Market' && m1.owner === 'Tester' && m1.description === 'Local test market', m1);
  check('market: parses plugins and inline commands', m1.pluginCount === 2 && m1.plugins[0].name === 'Inline Pack' && m1.plugins[0].installed === false, m1.plugins);
  check('market: no command text leaks in the public view', !JSON.stringify(m1).includes('Plan this'), true);
  err = null;
  try { await connectors.addMarketplace({ url: base + '/nope.json' }); } catch (e) { err = e; }
  check('market: missing manifest -> 404 message', !!err && err.status === 404, err && err.message);
  err = null;
  try { await connectors.addMarketplace({ url: base + '/bad-json' }); } catch (e) { err = e; }
  check('market: non-JSON answered -> clear error', !!err && /JSON/i.test(err.message), err && err.message);
  err = null;
  try { await connectors.addMarketplace({ repoUrl: 'https://gitlab.com/acme/tools' }); } catch (e) { err = e; }
  check('market: non-GitHub repoUrl rejected', !!err && /GitHub/i.test(err.message), err && err.message);

  // install inline plugin
  const inst = await connectors.installMarketplacePlugin(m1.id, 'Inline Pack');
  check('install: adds both commands', inst.ok && inst.added === 2 && inst.commands.join(',') === 'plan,sketch', inst);
  check('install: command expands with args', (connectors.expandPluginCommand('/plan ship it') || {}).prompt === 'Plan this:\nship it', connectors.expandPluginCommand('/plan ship it'));
  check('install: markdown-less inline prompt substitutes in place', (connectors.expandPluginCommand('/sketch a logo') || {}).prompt === 'Sketch an idea about a logo', connectors.expandPluginCommand('/sketch a logo'));
  const plan = connectors.publicPlugins().find((p) => p.command === 'plan');
  check('install: plugin carries origin + category', plan && plan.origin && plan.origin.marketplaceName === 'Local Market' && plan.origin.plugin === 'Inline Pack' && plan.category === 'Workflows', plan);
  const mAfter = connectors.publicMarketplaces().find((m) => m.id === m1.id);
  check('install: marketplace shows installed flags + commands', mAfter.plugins[0].installed === true && mAfter.plugins[0].installedCommands.join(',') === 'plan,sketch', mAfter.plugins[0]);
  const again = await connectors.installMarketplacePlugin(m1.id, 'Inline Pack');
  check('install: reinstall replaces, never duplicates', again.added === 2 && connectors.publicPlugins().filter((p) => p.command === 'plan').length === 1, connectors.publicPlugins().map((p) => p.command));

  // conflicts
  const beforeConflict = connectors.publicPlugins().length;
  err = null;
  try { await connectors.installMarketplacePlugin(m1.id, 'Taken Pack'); } catch (e) { err = e; }
  check('install: command clash rejected with clear message', !!err && /already uses \/taken/.test(err.message) && connectors.publicPlugins().length === beforeConflict, err && err.message);
  check('install: clash leaves the local plugin untouched', (connectors.expandPluginCommand('/taken x') || {}).prompt === 'local taken\n\nx' || (connectors.expandPluginCommand('/taken x') || {}).prompt.startsWith('local taken'), connectors.expandPluginCommand('/taken x'));
  err = null;
  try { await connectors.installMarketplacePlugin(m1.id, 'Nope'); } catch (e) { err = e; }
  check('install: plugin not in marketplace -> 404', !!err && err.status === 404, err && err.message);

  // refresh picks up the v2 manifest (same marketplace id)
  fixture.state.v2 = true;
  const mRef = await connectors.refreshMarketplace(m1.id);
  check('refresh: same id, updated name + count', mRef.id === m1.id && mRef.name === 'Local Market v2' && mRef.pluginCount === 3, mRef);
  const second = await connectors.installMarketplacePlugin(m1.id, 'Second Pack');
  check('refresh: newly listed plugin installs', second.added === 1 && connectors.publicPlugins().some((p) => p.command === 'polish'), second);

  // duplicate direct URL upserts instead of adding a second row
  fixture.state.v2 = false;
  const dup = await connectors.addMarketplace({ url: base + '/marketplace.json' });
  check('market: same direct URL upserts in place', dup.id === m1.id && connectors.publicMarketplaces().filter((m) => m.source === 'url:' + new URL(base).hostname).length === 1, dup.id);

  // delete keeps installed plugins, clears origin
  const del = connectors.deleteMarketplace(m1.id);
  check('market: delete returns ok', del.ok === true);
  const planAfterDel = connectors.publicPlugins().find((p) => p.command === 'plan');
  check('market: installed plugin survives delete as a local plugin', !!planAfterDel && planAfterDel.origin === null, planAfterDel);

  // ---- fake GitHub: repoUrl -> raw marketplace.json -> contents API -> raw markdown
  const realFetch = global.fetch;
  const ghUrls = [];
  global.fetch = async (url, init) => {
    const s = String(url);
    ghUrls.push(s);
    let mapped = null;
    if (s === 'https://raw.githubusercontent.com/acme/tools/main/.claude-plugin/marketplace.json') mapped = base + '/gh/.claude-plugin/marketplace.json';
    else if (s === 'https://api.github.com/repos/acme/tools/contents/plugins/reviewer/commands') mapped = base + '/gh/plugins/reviewer/commands';
    else if (s.startsWith('https://raw.githubusercontent.com/acme/tools/main/plugins/reviewer/commands/')) {
      mapped = base + '/gh/plugins/reviewer/commands/' + s.split('/').pop();
    } else if (s === 'https://api.github.com/repos/acme/tools/contents/plugins/missing/commands') mapped = base + '/gh/missing-listing';
    else if (s === 'https://raw.githubusercontent.com/acme/tools/dev/pkgs/.claude-plugin/marketplace.json') mapped = base + '/sub/.claude-plugin/marketplace.json';
    else if (s === 'https://api.github.com/repos/acme/tools/contents/pkgs/plugins/reviewer/commands?ref=dev') mapped = base + '/sub/plugins/reviewer/commands';
    else if (s === 'https://raw.githubusercontent.com/acme/tools/dev/pkgs/plugins/reviewer/commands/check.md') mapped = base + '/sub/plugins/reviewer/commands/check.md';
    if (mapped) return realFetch(mapped, init);
    return realFetch(url, init);
  };
  try {
    const gm = await connectors.addMarketplace({ repoUrl: 'https://github.com/acme/tools' });
    check('github: marketplace read from raw .claude-plugin/marketplace.json', gm.name === 'Acme Tools' && gm.repo && gm.repo.owner === 'acme' && gm.repo.repo === 'tools', gm);
    check('github: plugin entries with folder sources listed', gm.pluginCount === 2 && gm.plugins[0].name === 'Reviewer' && gm.plugins[0].source === 'plugins/reviewer', gm.plugins);
    const gi = await connectors.installMarketplacePlugin(gm.id, 'Reviewer');
    check('github: folder plugin installs its markdown commands', gi.ok && gi.added === 2 && gi.commands.sort().join(',') === 'audit,check', gi);
    const checkPlug = connectors.publicPlugins().find((p) => p.command === 'check');
    check('github: markdown front matter becomes name + description', checkPlug && checkPlug.name === 'Check thing' && checkPlug.description === 'Checks a change' && checkPlug.category === 'Developer tools', checkPlug);
    check('github: $ARGUMENTS substituted', (connectors.expandPluginCommand('/check src/a.js') || {}).prompt === 'Check this:\nsrc/a.js', connectors.expandPluginCommand('/check src/a.js'));
    check('github: non-markdown files skipped', !connectors.publicPlugins().some((p) => p.command === 'readme'));
    err = null;
    try { await connectors.installMarketplacePlugin(gm.id, 'Broken Source'); } catch (e) { err = e; }
    check('github: plugin with no commands reports a clear error', !!err && /no commands/i.test(err.message), err && err.message);
    err = null;
    try { await connectors.addMarketplace({ repoUrl: 'https://github.com/acme/nothing-here' }); } catch (e) { err = e; }
    check('github: repo without marketplace.json -> 404 naming the file', !!err && err.status === 404 && /\.claude-plugin\/marketplace\.json/.test(err.message), err && err.message);

    // Free /check for the subpath install.
    for (const p of connectors.publicPlugins().filter((x) => x.command === 'check' || x.command === 'audit')) connectors.deletePlugin(p.id);
    const sm = await connectors.addMarketplace({ repoUrl: 'https://github.com/acme/tools/tree/dev/pkgs' });
    check('github: /tree/<branch>/<subpath> reads from that folder', sm.name === 'Acme Tools' && sm.repo.branch === 'dev' && sm.repo.subpath === 'pkgs' && ghUrls.some((u) => u.includes('/dev/pkgs/.claude-plugin/marketplace.json')), sm.repo);
    const si = await connectors.installMarketplacePlugin(sm.id, 'Reviewer');
    check('github: subpath plugin installs via contents API with ref', si.added === 1 && si.commands[0] === 'check' && ghUrls.some((u) => u.includes('contents/pkgs/plugins/reviewer/commands')), ghUrls.slice(-6));
  } finally {
    global.fetch = realFetch;
  }

  // ---- live directory search (fake claude.com + GitHub manifests + TOML commands)
  {
    const items = [
      { title: 'Google Drive', slug: 'google-drive', oneLiner: 'Search, read, and upload files instantly', serverUrl: 'https://drivemcp.googleapis.com/mcp/v1', author: 'Google', categories: ['topic-files-documents'], verifiedTier: 'partner', iconUrl: 'https://assets.claude.com/x.svg', rank: 1 },
      { title: 'Gmail', slug: 'gmail', oneLiner: 'Read and send email', serverUrl: 'https://gmailmcp.googleapis.com/mcp/v1', author: 'Google', verifiedTier: 'partner', rank: 2 },
    ];
    const flight = 'abc:"items":' + JSON.stringify(items) + ',next:1';
    const html = '<script>self.__next_f.push([1,' + JSON.stringify(flight) + '])</script>';
    const official = { name: 'claude-plugins-official', plugins: [{ name: 'figma', description: 'Design in Figma', category: 'design', source: './external_plugins/figma', homepage: 'https://figma.com' }] };
    const community = { name: 'community', plugins: [{ name: 'caveman', description: 'Talk like caveman', source: { source: 'url', url: 'https://github.com/JuliusBrussee/caveman.git' }, homepage: 'https://getcaveman.dev/' }] };
    const cavemanManifest = { name: 'caveman', plugins: [{ name: 'caveman', description: 'Talk like caveman. Cut filler.', source: './', category: 'productivity' }] };
    const cavemanToml = 'description = "Caveman voice"\nprompt = "Switch to caveman mode. Args: {{args}}"\n';
    const okText = (body, type) => ({ ok: true, status: 200, headers: { get: () => type || 'text/plain' }, body: null, text: async () => body, json: async () => JSON.parse(body) });
    const notFound = () => ({ ok: false, status: 404, headers: { get: () => 'text/plain' }, body: null, text: async () => 'nope', json: async () => { throw new Error('404'); } });
    global.fetch = async (url) => {
      const s = String(url);
      if (s === 'https://claude.com/marketplace/connectors-plugins') return okText(html, 'text/html');
      if (s === 'https://raw.githubusercontent.com/anthropics/claude-plugins-official/main/.claude-plugin/marketplace.json') return okText(JSON.stringify(official));
      if (s === 'https://raw.githubusercontent.com/anthropics/claude-plugins-community/main/.claude-plugin/marketplace.json') return okText(JSON.stringify(community));
      if (s === 'https://raw.githubusercontent.com/JuliusBrussee/caveman/main/.claude-plugin/marketplace.json') return okText(JSON.stringify(cavemanManifest));
      if (s === 'https://api.github.com/repos/JuliusBrussee/caveman/contents/commands') return okText(JSON.stringify([{ name: 'caveman.toml', type: 'file' }]));
      if (s === 'https://raw.githubusercontent.com/JuliusBrussee/caveman/main/commands/caveman.toml') return okText(cavemanToml);
      return notFound();
    };
    try {
      const gd = await connectors.searchDirectory('google drive');
      check('directory: live connector search finds Google Drive first', gd.ok && gd.connectors.length === 1 && gd.connectors[0].name === 'Google Drive' && gd.connectors[0].url === 'https://drivemcp.googleapis.com/mcp/v1' && gd.connectors[0].verified === true, gd);
      check('directory: connector hit carries its claude.com logo', /^https:\/\//.test(gd.connectors[0].iconUrl || ''), gd.connectors[0]);
      const fig = await connectors.searchDirectory('figma');
      check('directory: plugin picture comes from its homepage favicon', fig.ok && fig.plugins.length === 1 && fig.plugins[0].iconUrl === 'https://www.google.com/s2/favicons?domain=figma.com&sz=64', fig.plugins[0]);
      const cv = await connectors.searchDirectory('caveman');
      check('directory: plugin search finds caveman from the community manifest', cv.ok && cv.plugins.length === 1 && cv.plugins[0].name === 'caveman' && cv.plugins[0].repo === 'JuliusBrussee/caveman', cv.plugins);
      check('directory: caveman hit carries its site favicon', cv.plugins[0].iconUrl === 'https://www.google.com/s2/favicons?domain=getcaveman.dev&sz=64', cv.plugins[0].iconUrl);
      const none = await connectors.searchDirectory('zzzz-nothing');
      check('directory: no matches returns empty lists', none.ok && none.connectors.length === 0 && none.plugins.length === 0, none);
      const gdi = connectors.installCatalogConnector({ name: 'Google Drive', url: 'https://drivemcp.googleapis.com/mcp/v1', iconUrl: 'https://assets.claude.com/gdrive.svg' });
      check('directory: install connector adds it to connectors', gdi.ok && gdi.connector.name === 'Google Drive' && connectors.publicConnectors().some((c) => c.url === 'https://drivemcp.googleapis.com/mcp/v1'), gdi.connector);
      check('directory: installed connector keeps its logo', gdi.connector.iconUrl === 'https://assets.claude.com/gdrive.svg', gdi.connector.iconUrl);
      const gdi2 = connectors.installCatalogConnector({ name: 'Google Drive', url: 'https://drivemcp.googleapis.com/mcp/v1' });
      check('directory: installing the same connector twice is idempotent', gdi2.alreadyInstalled === true);
      const t = connectors.parseCommandToml(cavemanToml, 'caveman');
      check('toml: command file parses description + prompt', t && t.command === 'caveman' && t.description === 'Caveman voice' && /\{\{args\}\}/.test(t.prompt), t);
      const cvi = await connectors.installCatalogPlugin({ repoUrl: 'https://github.com/JuliusBrussee/caveman', pluginName: 'caveman', iconUrl: cv.plugins[0].iconUrl });
      check('directory: caveman installs its TOML command as /caveman', cvi.ok && cvi.added === 1 && cvi.commands[0] === 'caveman' && connectors.publicPlugins().some((p) => p.command === 'caveman'), cvi);
      const installedCav = connectors.publicPlugins().find((p) => p.command === 'caveman');
      check('directory: installed plugin keeps its picture', installedCav && installedCav.iconUrl === 'https://www.google.com/s2/favicons?domain=getcaveman.dev&sz=64', installedCav && installedCav.iconUrl);
    } finally {
      global.fetch = realFetch;
    }
  }

  // persistence on disk
  await sleep(120);
  const disk = JSON.parse(fs.readFileSync(path.join(store.DATA_DIR, 'connectors.json'), 'utf8'));
  check('disk: connectors.json stores marketplaces', Array.isArray(disk.marketplaces) && disk.marketplaces.length >= 1 && disk.marketplaces.some((m) => m.name === 'Acme Tools'), disk.marketplaces && disk.marketplaces.map((m) => m.name));
  check('disk: stored plugins keep origin', Array.isArray(disk.plugins) && disk.plugins.some((p) => p.origin && p.origin.marketplaceName === 'Acme Tools'));

  try { fixture.server.close(); } catch { /* ignore */ }
}

// ---- app REST e2e ----
async function e2e() {
  console.log('\n== end-to-end: plugins API ==');
  const DATA = path.join(os.tmpdir(), 'switcher-plug-e2e-' + Date.now());
  fs.mkdirSync(DATA, { recursive: true });
  const fixture = await startFixtureServer({ hits: [] });
  const base = 'http://127.0.0.1:' + fixture.port;
  const PORT = await freePort();
  const APP = 'http://127.0.0.1:' + PORT;
  let child = null, fdOut = null, fdErr = null;
  const mock = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<!doctype html><html><body><div contenteditable="true"></div></body></html>'); });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  try {
    const A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const now = Date.now();
    fs.writeFileSync(path.join(DATA, 'accounts.json'), JSON.stringify([
      { Id: A, Name: 'Main', Email: 'main@example.com', Type: 'claude', CreatedAt: new Date(now).toISOString(), Status: 'ready' },
    ]));
    fs.writeFileSync(path.join(DATA, 'conversation.json'), JSON.stringify({ messages: [], currentChatId: '' }));
    fs.writeFileSync(path.join(DATA, 'switcher-config.json'), JSON.stringify({
      autoSwitch: true, autoContinue: false, checkIntervalMs: 5000, cooldownMinutes: 300,
      handoffChars: 30000, handoffSaveFile: false, downloadDir: DATA, currentId: A,
      themeVersion: 5, themePreset: 'white', doneSound: 'off', uiSounds: false,
    }));
    fdOut = fs.openSync(path.join(DATA, 'app-out.log'), 'a');
    fdErr = fs.openSync(path.join(DATA, 'app-err.log'), 'a');
    child = spawn(process.execPath, ['src/main.js', '--no-shell'], {
      cwd: ROOT,
      env: { ...process.env, SWITCHER_PORT: String(PORT), SWITCHER_DATA_DIR: DATA, SWITCHER_CLAUDE_URL: 'http://127.0.0.1:' + mock.address().port + '/new' },
      stdio: ['ignore', fdOut, fdErr],
    });
    await waitFor(async () => (await fetch(APP + '/api/ping')).ok, 15000, 'app ping');

    const api = async (method, p, body) => {
      const r = await fetch(APP + p, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
      let j = null;
      try { j = await r.json(); } catch { /* ignore */ }
      return { status: r.status, j };
    };

    let r = await api('GET', '/api/state');
    check('api: state lists workflows, popular plugins + empty marketplaces', Array.isArray(r.j.workflows) && r.j.workflows.length >= 4 && Array.isArray(r.j.popularPlugins) && r.j.popularPlugins.length >= 6 && Array.isArray(r.j.marketplaces) && r.j.marketplaces.length === 0, { m: r.j.marketplaces, w: r.j.workflows && r.j.workflows.length, p: r.j.popularPlugins && r.j.popularPlugins.length });

    r = await api('GET', '/api/plugins/catalog');
    check('api: catalog lists popular plugins', r.status === 200 && r.j.popularPlugins.length >= 6 && r.j.popularPlugins.every((p) => p.installed === false), r.j);
    r = await api('POST', '/api/plugins/catalog/pp-commit/install', {});
    check('api: install catalog plugin -> 200 + plugin list', r.status === 200 && r.j.added === 1 && r.j.plugins.some((p) => p.command === 'commit') && r.j.popularPlugins.find((p) => p.id === 'pp-commit').installed === true, r.j && r.j.commands);
    r = await api('POST', '/api/plugins/catalog/pp-commit/install', {});
    check('api: install catalog plugin again is a no-op', r.status === 200 && r.j.added === 0 && r.j.alreadyInstalled === true, r.j);
    r = await api('POST', '/api/plugins/catalog/pp-nope/install', {});
    check('api: unknown catalog plugin -> 404', r.status === 404, r);

    r = await api('POST', '/api/plugins/import', { fileName: 'daily.md', content: '---\nname: Daily note\n---\nWrite a daily note from:\n$ARGUMENTS' });
    check('api: markdown import -> 200 plugin', r.status === 200 && r.j.plugin && r.j.plugin.command === 'daily' && r.j.plugin.prompt.includes('{{args}}'), r.j);

    r = await api('POST', '/api/workflows/wf-release/install', {});
    check('api: workflow install adds a command', r.status === 200 && r.j.added === 1 && r.j.plugins.some((p) => p.command === 'changelog'), r.j && r.j.commands);
    r = await api('POST', '/api/workflows/wf-release/install', {});
    check('api: workflow install again skips existing', r.status === 200 && r.j.added === 0 && r.j.skipped.join(',') === 'changelog', r.j && r.j.skipped);
    r = await api('POST', '/api/workflows/wf-nope/install', {});
    check('api: unknown workflow -> 404', r.status === 404, r);

    r = await api('POST', '/api/marketplaces', { url: base + '/marketplace.json' });
    check('api: add marketplace (direct URL) -> 200', r.status === 200 && r.j.marketplace && r.j.marketplace.name === 'Local Market' && r.j.marketplace.pluginCount === 2, r.j);
    const mid = r.j.marketplace && r.j.marketplace.id;
    r = await api('POST', '/api/marketplaces', { repoUrl: 'https://gitlab.com/acme/tools' });
    check('api: bad marketplace URL -> 400 with message', r.status === 400 && /GitHub/i.test(r.j.error || ''), r);

    r = await api('GET', '/api/state');
    check('api: /api/state carries marketplaces', r.j.marketplaces.some((m) => m.id === mid));
    r = await api('POST', '/api/marketplaces/' + mid + '/install', { plugin: 'Inline Pack' });
    check('api: install marketplace plugin -> 200 + fresh plugin list', r.status === 200 && r.j.added === 2 && r.j.plugins.some((p) => p.command === 'plan'), r.j && r.j.commands);
    r = await api('POST', '/api/plugins', { command: 'taken', prompt: 'local' });
    check('api: local /taken plugin added for the clash test', r.status === 200, r);
    r = await api('POST', '/api/marketplaces/' + mid + '/install', { plugin: 'Taken Pack' });
    check('api: conflicting command -> 400 with message', r.status === 400 && /already uses \/taken/.test(r.j.error || ''), r);
    r = await api('POST', '/api/marketplaces/' + mid + '/install', { plugin: 'Missing' });
    check('api: unknown marketplace plugin -> 404', r.status === 404, r);
    r = await api('POST', '/api/marketplaces/m_0000000000/install', { plugin: 'X' });
    check('api: unknown marketplace -> 404', r.status === 404, r);
    fixture.state.v2 = true;
    r = await api('POST', '/api/marketplaces/' + mid + '/refresh', {});
    check('api: refresh marketplace -> 200 v2', r.status === 200 && r.j.marketplace.name === 'Local Market v2' && r.j.marketplace.pluginCount === 3, r.j);
    r = await api('POST', '/api/marketplaces/' + mid + '/install', { plugin: 'Second Pack' });
    check('api: install plugin found after refresh', r.status === 200 && r.j.commands[0] === 'polish', r.j);
    r = await api('DELETE', '/api/marketplaces/' + mid);
    check('api: delete marketplace -> 200, plugin stays local', r.status === 200 && r.j.ok === true, r.j);
    r = await api('GET', '/api/connectors');
    check('api: GET /api/connectors includes marketplaces + workflows', Array.isArray(r.j.marketplaces) && Array.isArray(r.j.workflows) && r.j.marketplaces.length === 0, r.j && r.j.marketplaces);
    r = await api('GET', '/api/state');
    const plan = r.j.plugins.find((p) => p.command === 'plan');
    check('api: installed plugin survives with origin cleared', !!plan && plan.origin === null, plan);
    r = await api('POST', '/api/plugins', { command: 'plan', prompt: 'dup' });
    check('api: adding a duplicate command is still rejected', r.status === 400, r);
  } finally {
    try { if (child) child.kill(); } catch { /* ignore */ }
    try { mock.close(); } catch { /* ignore */ }
    try { fixture.server.close(); } catch { /* ignore */ }
    await sleep(300);
    for (const fd of [fdOut, fdErr]) { try { if (fd != null) fs.closeSync(fd); } catch { /* ignore */ } }
    try { fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* ignore */ }
  }
}

(async () => {
  try {
    await unitChecks();
    await e2e();
  } catch (e) {
    failures++;
    console.error('PLUGINS CHECK CRASH', e);
  }
  try { fs.rmSync(UNIT_DATA, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* ignore */ }
  console.log(failures ? `\nPLUGINS CHECK FAILED (${failures})` : '\nPLUGINS CHECK OK');
  process.exit(failures ? 1 : 0);
})();
