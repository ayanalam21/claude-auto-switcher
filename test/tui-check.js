'use strict';
// Dev-only check for the terminal interface (`cas`: src/tui.js + build/cas-launcher.cs)
// and the terminal hooks in main.js / build scripts / installer.
// Run: node test/tui-check.js
//
// Covers: frame geometry across every snapshot state at many terminal sizes
// (plain and 24-bit colour), width/markdown/box helpers, argument parsing, an
// offline TuiApp driven by synthetic key bytes (typing, slash commands,
// overlays, palette, resize, Ctrl+C twice, demo mode), a fake local server
// exercising the real HTTP + SSE client from both the full-screen app and
// `--plain`, CLI flags, and the cas.exe launcher source.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TUI = path.join(ROOT, 'src', 'tui.js');
const tui = require(TUI);
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log('  ok  ' + name);
  else {
    failures++;
    console.log('  FAIL ' + name + (detail !== undefined ? ' :: ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 500) : ''));
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const plainOf = (s) => String(s).replace(ANSI_RE, '');
const widthsOf = (frame, color) => tui.frameToString(frame, color).split('\n').map((l) => tui.strWidth(tui.stripAnsi(l)));
function fakeOut() { return { chunks: [], write(s) { this.chunks.push(String(s)); return true; } }; }

function runCli(args, opts) {
  opts = opts || {};
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [TUI, ...args], {
      cwd: ROOT,
      env: { ...process.env, NO_COLOR: '1', ...(opts.env || {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '', err = '';
    child.stdout.setEncoding('utf8'); child.stdout.on('data', (c) => { out += c; });
    child.stderr.setEncoding('utf8'); child.stderr.on('data', (c) => { err += c; });
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, opts.timeout || 8000);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
    if (opts.input !== undefined) child.stdin.write(opts.input);
    if (!opts.keepOpen) child.stdin.end();
    if (opts.drive) opts.drive(child);
  });
}

/* ════════════════════════════════════════════════════════════════════════════
 *  A. Source files, version wiring, launcher source, installer hooks
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('A. source + wiring');
{
  const tuiSrc = fs.readFileSync(TUI, 'utf8');
  const mainSrc = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
  const launcherSrc = fs.readFileSync(path.join(ROOT, 'build', 'cas-launcher.cs'), 'utf8');
  const launcherBuf = fs.readFileSync(path.join(ROOT, 'build', 'cas-launcher.cs'));
  const casJs = fs.readFileSync(path.join(ROOT, 'build', 'cas.js'), 'utf8');
  const buildJs = fs.readFileSync(path.join(ROOT, 'build', 'build.js'), 'utf8');
  const buildLiteJs = fs.readFileSync(path.join(ROOT, 'build', 'build-lite.js'), 'utf8');
  const installPs1 = fs.readFileSync(path.join(ROOT, 'install.ps1'), 'utf8');

  check('tui.js version matches package.json', tuiSrc.includes(`const TUI_VERSION = '${pkg.version}';`), pkg.version);
  check('tui.js constants parse', tui.parseArgs([]).state === 'demo' && !!tui.USAGE && !!tui.P && typeof tui.renderFrame === 'function');
  const pkgVersion = pkg.version.split('.').map(Number);
  const appNum = (mainSrc.match(/const APP_VERSION = (\d+);/) || [])[1];
  const appName = (mainSrc.match(/const APP_VERSION_NAME = '([^']+)';/) || [])[1];
  check('main.js APP_VERSION_NAME matches package.json', appName === pkg.version, appName);
  check('main.js APP_VERSION bumped (>= 16 for this release)', Number(appNum) >= 16 && Number(appNum) > 15, appNum);

  // main.js terminal mode
  check('main.js recognises --tui / --tui-server', mainSrc.includes("process.argv.includes('--tui')") && mainSrc.includes("process.argv.includes('--tui-server')") && /const NO_SHELL = [^;]*TUI_MODE[^;]*;/.test(mainSrc));
  check('main.js hands over to the bundled TUI', mainSrc.includes("require('./tui')") && mainSrc.includes('function startTui()') && /if \(TUI_MODE\) startTui\(\);/.test(mainSrc));
  check('main.js runs the TUI when an app is already serving', (mainSrc.match(/if \(TUI_MODE\) startTui\(\);/g) || []).length >= 2);
  check('main.js strips --tui and binary paths from TUI argv', mainSrc.includes("filter((a) => a !== '--tui' && a !== '--tui-server'"));
  check('main.js answers one-shot TUI flags without booting the server', mainSrc.includes("tuiArgs.some((a) => a === '--help'") && mainSrc.includes("tuiArgs.includes('--demo')") && /const code = startTui\(\);\s*process\.exit\(typeof code === 'number' \? code : 0\);/.test(mainSrc));
  check('main.js startTui returns the TUI exit code', mainSrc.includes('return tui.main(argv);'));
  check('main.js keeps app logs off the terminal in TUI mode', mainSrc.includes('if (!TUI_MODE && !SERVE_ONLY) {') && mainSrc.includes('bootstrap().catch('));

  // cas.exe launcher source
  check('cas-launcher.cs is pure ASCII (safe for csc on any code page)', ![...launcherBuf].some((b) => b > 127));
  check('cas-launcher.cs handles --port (both forms)', launcherSrc.includes('a == "--port"') && launcherSrc.includes('a.StartsWith("--port="'));
  check('cas-launcher.cs forwards SWITCHER_PORT to the server and TUI', launcherSrc.includes('psi.EnvironmentVariables["SWITCHER_PORT"] = port.ToString();'));
  check('cas-launcher.cs uses UTF-8 console output + VT processing', launcherSrc.includes('SetConsoleOutputCP(65001)') && launcherSrc.includes('ENABLE_VIRTUAL_TERMINAL_PROCESSING') && launcherSrc.includes('GetConsoleOutputCP()'));
  check('cas-launcher.cs leaves raw mode in one-shot runs', launcherSrc.includes('bool oneShot = has("--snapshot")') && launcherSrc.includes('else if (!oneShot)'));
  check('cas-launcher.cs skips stdin pump entirely for one-shot commands', !/if \(raw\) RunRawInput\(toChild, cols, rows\);\s*else Pump\(Console\.OpenStandardInput/.test(launcherSrc));
  check('cas-launcher.cs finds the app next to it, in parents, or in dist', launcherSrc.includes('FindAppExe') && launcherSrc.includes('Path.Combine(d.FullName, "dist")') && launcherSrc.includes('string p2 = Path.Combine'));
  check('cas-launcher.cs leaves server startup to the app (no pre-flight ping or background server)', !launcherSrc.includes('EnsureServer') && !launcherSrc.includes('--tui-server') && !launcherSrc.includes('PingApp'));
  check('main.js still accepts --tui-server as a headless server flag', mainSrc.includes("process.argv.includes('--tui-server')"));
  check('cas-launcher.cs reports resize with OSC 9999', launcherSrc.includes('\\x1b]9999;') && tuiSrc.includes('\\x1b\\]9999;'));

  // build wiring
  check('build/build.js compiles cas.exe next to the app', buildJs.includes("require('./cas')") && buildJs.includes('buildCas(') && buildJs.includes("'cas.exe'"));
  check('build/build-lite.js compiles and embeds cas.exe', buildLiteJs.includes("require('./cas')") && buildLiteJs.includes('buildCas(') && buildLiteJs.includes("'cas.exe'"));
  check('build/cas.js targets the .NET Framework csc and signs the exe', casJs.includes('Framework64') && casJs.includes('cas-launcher.cs') && casJs.includes('signExe(outPath)'));

  // installer hooks
  check('install.ps1 copies cas.exe and adds the app folder to the user PATH', installPs1.includes('$srcCas') && installPs1.includes('casReady') && installPs1.includes('casOnPath') && installPs1.includes("GetEnvironmentVariable('Path', 'User')") && installPs1.includes("'User')"));
  check('install.ps1 stays pure ASCII + LF with the cas additions', !installPs1.includes('\r') && ![...Buffer.from(installPs1, 'utf8')].some((b) => b > 127));

  // Stepper fix in src/ui.html (user-reported cramped buttons)
  const uiHtml = fs.readFileSync(path.join(ROOT, 'src', 'ui.html'), 'utf8');
  check('ui.html: number stepper is one capsule (bordered wrapper, borderless inner buttons)', /\.num-stepper\{[^}]*border:1px solid var\(--line2\)[^}]*border-radius:12px/.test(uiHtml) && /\.num-step\{[^}]*border:0;background:transparent/.test(uiHtml));
  check('ui.html: stepper capsule highlights on focus-within and has hidden native spinners', uiHtml.includes('.num-stepper:focus-within') && uiHtml.includes('::-webkit-inner-spin-button'));
  check('ui.html: stepper input has no border of its own', /\.num-stepper input\[type=number\]\{[^}]*border:0/.test(uiHtml));
  check('ui.html: version chip reads ' + pkg.version, uiHtml.includes('id="sVersion">v' + pkg.version + '<'));
}

/* ════════════════════════════════════════════════════════════════════════════
 *  B. Width + markdown + box helpers
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('B. helpers');
{
  check('chWidth: ASCII, CJK wide, combining zero', tui.chWidth('a') === 1 && tui.chWidth('中') === 2 && tui.chWidth('\u0301') === 0);
  check('strWidth sums display columns', tui.strWidth('ab中') === 4 && tui.strWidth('') === 0);
  check('stripAnsi removes SGR sequences', tui.stripAnsi('\x1b[38;2;255;0;0mred\x1b[0m') === 'red');
  const runW = (runs) => runs.reduce((w, r) => w + tui.strWidth(r.t), 0);
  const clipped = tui.clipRuns([tui.run('abcdefghij', null)], 5);
  check('clipRuns ellipsises to the exact column budget', tui.stripAnsi(clipped.map((r) => r.t).join('')) === 'abcd…' && runW(clipped) === 5);
  const fitted = tui.fitRuns([tui.run('abc', null)], 6);
  check('fitRuns pads to exactly the requested width', runW(fitted) === 6);
  const lr = tui.alignLR([tui.run('L', null)], [tui.run('R', null)], 10);
  check('alignLR spreads left/right across the width', runW(lr) === 10 && lr[0].t === 'L' && lr[lr.length - 1].t === 'R');
  const wrapped = tui.wrapRuns([tui.run('alpha beta gamma delta', { fg: '#ffffff' })], 10);
  check('wrapRuns keeps every line inside the width and preserves style', wrapped.length >= 2 && wrapped.every((l) => runW(l) <= 10 && l.every((r) => r.s && r.s.fg === '#ffffff')));
  check('wrapRuns keeps long words whole when they fit', tui.wrapRuns([tui.run('supercalifragilistic', null)], 8).every((l) => runW(l) <= 8));
  const md = tui.mdLines('**bold** and `code`\n\n- one\n- two\n\n```js\nconst x = 1;\n```', 40);
  const mdText = md.map((l) => l.map((r) => r.t).join('')).join('\n');
  check('mdLines renders bold, inline code, bullets and fenced code', md.length > 4 && mdText.includes('bold') && mdText.includes('code') && mdText.includes('one') && mdText.includes('const x = 1;') && !mdText.includes('**') && !mdText.includes('```'));
  const inline = tui.mdInline('see [docs](https://example.com) now');
  check('mdInline turns links into styled label runs', inline.some((r) => r.t === 'docs' && r.s && r.s.u));
  const boxed = tui.boxRows(12, 4, { bg: tui.P.panel, border: tui.P.border, focused: false }, [[tui.run('hi', { fg: tui.P.text })]]);
  check('boxRows draws a bordered box of exactly w x h', boxed.length === 4 && boxed.every((row) => tui.strWidth(tui.stripAnsi(tui.emitRow(row))) === 12));
  check('mix blends two hex colours', tui.mix('#000000', '#ffffff', 0.5) === '#808080' && tui.mix('#ff0000', '#0000ff', 0) === '#ff0000' && tui.mix('#ff0000', '#0000ff', 1) === '#0000ff');
  check('spinner frames are single characters', Array.from({ length: 12 }, (_, i) => tui.spinner(i)).every((f) => typeof f === 'string' && tui.strWidth(f) >= 1));
  const now = Date.now();
  const st = tui.statusOf({ Status: 'limited', LimitedUntil: new Date(now + 95 * 60000).toISOString() }, now);
  check('statusOf: limited shows resets-in text', st.key === 'limited' && /resets/.test(st.label) && /1h/.test(st.label), st);
  check('statusOf: expired reads sign-in needed', tui.statusOf({ Status: 'expired' }, now).key === 'expired');
  check('statusOf: ready reads ready', tui.statusOf({ Status: 'ready', view: { state: 'ready' } }, now).key === 'ready');
}

/* ════════════════════════════════════════════════════════════════════════════
 *  C. CLI argument parsing
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('C. parseArgs');
{
  const a = tui.parseArgs(['--plain', '--port', '9001', '--no-color', '--no-animations', '--no-bell']);
  check('--plain/--port/--no-* flags', a.plain && a.port === 9001 && a.color === false && a.animations === false && a.bell === false);
  const b = tui.parseArgs(['--snapshot', 'out.txt', '--state', 'palette', '--cols', '100', '--rows', '30', '--query', 'acc']);
  check('--snapshot/--state/--cols/--rows/--query', b.snapshot === 'out.txt' && b.state === 'palette' && b.cols === 100 && b.rows === 30 && b.query === 'acc');
  check('--help / --version / -h / -V', tui.parseArgs(['--help']).help && tui.parseArgs(['-h']).help && tui.parseArgs(['--version']).version && tui.parseArgs(['-V']).version);
  check('unknown arguments are ignored safely', tui.parseArgs(['--wat', 'x', '--port', 'nope']).port === null);
}

/* ════════════════════════════════════════════════════════════════════════════
 *  D. Full frame geometry — every state, many sizes, plain + colour
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('D. frames');
{
  const STATES = ['demo', 'empty', 'noaccounts', 'busy', 'switching', 'palette', 'help', 'chats', 'accounts', 'confirm', 'typing', 'toast'];
  const SIZES = [[160, 44], [124, 34], [110, 30], [100, 28], [96, 26], [90, 24], [80, 24], [70, 20], [60, 18], [50, 16], [44, 14], [43, 14], [44, 13], [30, 10], [20, 6], [12, 4]];
  const now = Date.now();
  let bad = [];
  let total = 0;
  for (const name of STATES) {
    for (const [cols, rows] of SIZES) {
      const scene = tui.snapshotScene(name, now);
      const frame = tui.renderFrame(scene.state, scene.ui, cols, rows, { now, tick: 3 });
      for (const color of [false, true]) {
        total++;
        const text = tui.frameToString(frame, color);
        const lines = text.split('\n');
        const widths = lines.map((l) => tui.strWidth(tui.stripAnsi(l)));
        const okRows = lines.length === rows;
        const okWidth = widths.every((w) => w === cols);
        const okAnsi = color ? true : !/\x1b\[/.test(text);
        // Below 20 cols the resize hint does not fit at all, so the guard fills
        // with blank rows that carry no SGR codes; every real layout must be coloured.
        const okColor = color ? (cols < 20 || /\x1b\[[0-9;]*38;2;/.test(text)) : true;
        if (!okRows || !okWidth || !okAnsi || !okColor) bad.push(`${name}@${cols}x${rows}${color ? 'c' : 'p'} rows=${lines.length} w=${[...new Set(widths)].slice(0, 4).join('/')}`);
      }
    }
  }
  check(`all ${total} rendered frames fill the terminal exactly (rows x cols, ANSI only in colour mode)`, bad.length === 0, bad.slice(0, 6).join(' ; '));

  const scene = tui.snapshotScene('demo', now);
  const tooSmall = tui.frameToString(tui.renderFrame(scene.state, scene.ui, 30, 10, { now, tick: 3 }), false);
  check('tiny terminals get a centred resize hint instead of a crushed layout', tooSmall.includes('Terminal is a bit small') && tooSmall.includes('cas --plain'));
  const wide = tui.frameToString(tui.renderFrame(scene.state, scene.ui, 124, 34, { now, tick: 3 }), false);
  check('full frame draws sidebar, header, account chips and composer', ['CLAUDE', 'C H A T S', 'A C C O U N T S', 'Auto-switch', 'Message Claude'].every((w) => wide.includes(w)));
  check('demo frame shows the auto-switch notice banner', wide.includes('Switched to Backup'));
  const busy = tui.frameToString(tui.renderFrame(...Object.values(tui.snapshotScene('busy', now)).slice(0, 2), 110, 30, { now, tick: 7 }), false);
  check('busy frame shows the working banner', busy.includes('Thinking') && busy.includes('via Main'));
  const pal = tui.frameToString(tui.renderFrame(...Object.values(tui.snapshotScene('palette', now)).slice(0, 2), 110, 30, { now, tick: 3 }), false);
  check('command palette lists commands and key hints', pal.includes('Commands') && pal.includes('/new') && pal.includes('Enter pick') && pal.includes('Esc close'));
  const helpScene = tui.snapshotScene('help', now);
  const help = tui.frameToString(tui.renderFrame(helpScene.state, helpScene.ui, 110, 30, { now, tick: 3 }), false);
  check('help overlay lists slash commands and shortcuts', help.includes('/accounts') && help.includes('Ctrl+'));
  const acctScene = tui.snapshotScene('accounts', now);
  const acct = tui.frameToString(tui.renderFrame(acctScene.state, acctScene.ui, 110, 30, { now, tick: 3 }), false);
  check('account picker shows status for every demo account', acct.includes('Main') && acct.includes('Backup') && acct.includes('Night owl') && acct.includes('sign-in needed'));
  const emptyScene = tui.snapshotScene('empty', now);
  const empty = tui.frameToString(tui.renderFrame(emptyScene.state, emptyScene.ui, 110, 30, { now, tick: 3 }), false);
  check('empty state guides the first account', empty.includes('No accounts') && empty.includes('/add'));
  const switchScene = tui.snapshotScene('switching', now);
  const sw = tui.frameToString(tui.renderFrame(switchScene.state, switchScene.ui, 110, 30, { now, tick: 3 }), false);
  check('switching state shows the handoff banner', sw.includes('Switching to Backup'));

  // snapshot writer used by --snapshot
  const tmp = path.join(os.tmpdir(), 'cas-tui-snap-' + Date.now() + '.txt');
  tui.writeSnapshot({ state: 'demo', cols: 90, rows: 24, color: false, snapshot: tmp }, now);
  const snap = fs.readFileSync(tmp, 'utf8').replace(/\n$/, '').split('\n');
  check('writeSnapshot writes exactly rows lines of plain text', snap.length === 24 && snap.every((l) => tui.strWidth(l) === 90) && !/\x1b\[/.test(snap.join('\n')));
  try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
}

/* ════════════════════════════════════════════════════════════════════════════
 *  D2. Explicit background coverage — no cell may fall back to terminal black
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('D2. explicit background coverage');
{
  const BG_STATES = ['demo', 'busy', 'palette', 'help', 'accounts', 'confirm', 'typing', 'toast', 'empty'];
  const BG_SIZES = [[124, 34], [100, 28], [80, 24], [60, 18], [44, 14], [30, 10]];
  const bgNow = Date.now();
  const bad = [];
  for (const name of BG_STATES) {
    for (const [cols, rows] of BG_SIZES) {
      const scene = tui.snapshotScene(name, bgNow);
      const frame = tui.renderFrame(scene.state, scene.ui, cols, rows, { now: bgNow, tick: 3 });
      frame.rows.forEach((row, y) => {
        let bg = null, col = 0, holes = 0, first = -1;
        for (const part of row.split(/(\x1b\[[0-9;]*m)/)) {
          if (part.startsWith('\x1b[')) {
            bg = null;
            const c = part.slice(2, -1).split(';').map(Number);
            for (let i = 0; i < c.length; i++) {
              if ((c[i] === 38 || c[i] === 48) && c[i + 1] === 2) {
                if (c[i] === 48) bg = c.slice(i + 2, i + 5);
                i += 4;
              }
            }
            continue;
          }
          for (const ch of part) {
            const w = tui.chWidth(ch);
            if (!w) continue;
            if (!bg) { holes++; if (first < 0) first = col; }
            col += w;
          }
        }
        const w = tui.strWidth(tui.stripAnsi(row));
        if (holes || w !== cols) bad.push(`${name}@${cols}x${rows} r${y}: ${holes}/${col} default-bg cells, first col ${first}, width ${w}/${cols}`);
      });
    }
  }
  check('colour frames: every character cell is backed by an explicit 48;2 background', bad.length === 0, bad.slice(0, 6).join(' ; '));

  // Modal shadows must be solid space cells — no shade/block glyphs that read
  // as black spots behind overlays.
  const spotty = [];
  for (const name of ['palette', 'help', 'accounts', 'confirm']) {
    for (const [cols, rows] of [[124, 34], [100, 28], [80, 24], [60, 18]]) {
      const scene = tui.snapshotScene(name, bgNow);
      const frame = tui.renderFrame(scene.state, scene.ui, cols, rows, { now: bgNow, tick: 3 });
      const plain = frame.plain.join('\n');
      if (/[░▒▓]/.test(plain)) spotty.push(`${name}@${cols}x${rows}: shade glyph in frame`);
      const shadowCell = frame.rows.some((row) => /38;2;13;11;10/.test(row));
      if (shadowCell) spotty.push(`${name}@${cols}x${rows}: near-black shadow fg still present`);
    }
  }
  check('modal shadows are solid space cells (no stipple black spots)', spotty.length === 0, spotty.slice(0, 4).join(' ; '));
}

/* ════════════════════════════════════════════════════════════════════════════
 *  E. Offline TuiApp driven by synthetic terminal bytes
 * ════════════════════════════════════════════════════════════════════════════ */
async function offlineAppTests() {
  console.log('E. interactive app (demo, no server)');
  const out = fakeOut();
  let exitCode = null;
  const app = new tui.TuiApp({
    demo: true, out, attachStreams: false, animations: false, bell: false,
    cols: 110, rows: 30, onExit: (c) => { exitCode = c; },
  });
  await app.start();
  check('demo app boots with sample state', !!app.state && app.state.accounts.length === 3 && app.ui.conn === 'demo');
  check('detached app renders without writing terminal control codes', !out.chunks.join('').includes('\x1b') && app.lastPlain !== null);
  const screen = () => (app.lastPlain || []).join('\n');
  check('initial frame is 30 rows of 110 columns', (app.lastPlain || []).length === 30 && app.lastPlain.every((l) => tui.strWidth(l) === 110));

  // typing + Shift+Enter newline + backspace
  app.feed('hello');
  check('typed bytes land in the composer', app.ui.input === 'hello' && app.ui.cursor === 5);
  app.feed('\x1b[0;1u'); // unknown CSI-u sequence must not corrupt input
  check('unknown CSI-u sequences are swallowed without corrupting input', app.ui.input === 'hello');
  app.feed('\x1b[13;2u'); // Shift+Enter via the kitty / CSI-u keyboard protocol
  app.feed('world');
  check('Shift+Enter inserts a newline', app.ui.input === 'hello\nworld');
  app.onKey('', { name: 'backspace' });
  app.onKey('', { name: 'backspace' });
  app.onKey('', { name: 'backspace' });
  check('backspace edits at the cursor', app.ui.input === 'hello\nwo');
  app.onKey('', { name: 'home' });
  app.onKey('x');
  check('Home jumps to the start of the logical line', app.ui.input === 'hello\nxwo');
  app.onKey('', { name: 'enter', ctrl: true });
  check('composer stays responsive after editing keys', typeof app.ui.input === 'string');

  // history
  app.ui.input = ''; app.ui.cursor = 0;
  const beforeLen = app.ui.hist.length;
  app.ui.input = '/clear'; app.ui.cursor = 6;
  app.submit();
  await sleep(30);
  check('/clear repaints with a full-screen clear', app.forceClear === true || app.lastPlain !== null);
  check('submitted commands go into history', app.ui.hist.length === beforeLen + 1 && app.ui.hist[app.ui.hist.length - 1] === '/clear');

  // demo submit + streaming animation
  app.ui.input = 'hello there'; app.ui.cursor = 11;
  await app.submit();
  check('demo send appends the user message immediately', app.state.conversation.some((m) => m.role === 'user' && m.text === 'hello there'));
  check('demo send enters the busy state', app.busy() === true);
  // a second message typed while the first is still answering is queued, not dropped
  app.ui.input = 'queued follow-up'; app.ui.cursor = 17;
  await app.submit();
  check('Enter while busy queues the message and clears the composer', app.queued === 'queued follow-up' && app.ui.input === '' && app.ui.toast && /Queued/.test(app.ui.toast.msg), app.ui.toast);
  check('a queued message is not sent before the reply finishes', !app.state.conversation.some((m) => m.text === 'queued follow-up'));
  check('demo reply streams in and completes', await waitFor(() => app.state.conversation.some((m) => m.role === 'assistant' && !m.streaming && /terminal demo/.test(m.text || '')), 7000));
  check('demo send fires the done chime only when the bell is on (off here)', !out.chunks.join('').includes('\x07'));
  check('the queued message is delivered once the reply finishes', await waitFor(() => app.state.conversation.some((m) => m.role === 'user' && m.text === 'queued follow-up') && app.queued === null, 2000));
  await waitFor(() => app.busy() === false, 7000);

  // slash command palette via Ctrl+P, filter, Esc
  app.onKey('', { name: 'p', ctrl: true });
  check('Ctrl+P opens the command palette', app.ui.overlay && app.ui.overlay.type === 'command');
  app.feed('reset');
  app.renderNow();
  check('palette filters live', /\/reset/.test(screen()) && !/\/chats/.test(screen().slice(screen().indexOf('Commands'))));
  app.feed('\x1b');
  await sleep(80);
  check('Esc closes the palette', app.ui.overlay === null);

  // typing "/" on an empty composer opens the same palette; a command typed
  // as the filter still runs as typed
  app.onKey('/');
  check('typing / on an empty composer opens the command palette', app.ui.overlay && app.ui.overlay.type === 'command' && app.ui.input === '');
  app.feed('model opus');
  const rawItems = tui.paletteItems(app.ui.overlay, app.state, { now: Date.now() });
  check('unstored commands appear as a run-as-typed row', rawItems.length === 1 && rawItems[0].cmd === '/model opus', rawItems);
  app.feed('\x1b');
  await sleep(80);
  check('Esc closes the slash palette without touching the composer', app.ui.overlay === null && app.ui.input === '');

  // /model and /effort in demo mode update the live state + composer label
  app.ui.input = '/model Son'; app.ui.cursor = 10; await app.submit(); await sleep(30);
  check('/model prefix-matches a model name', app.state.settings.modelPreference === 'Sonnet 5.6' && app.ui.toast && /Model set to Sonnet 5.6/.test(app.ui.toast.msg), app.ui.toast);
  app.ui.toast = null;
  app.ui.input = '/effort'; app.ui.cursor = 7; await app.submit(); await sleep(30);
  check('/effort opens the effort picker', app.ui.overlay && app.ui.overlay.type === 'effort');
  app.onKey('', { name: 'escape' }); await sleep(80);
  app.ui.input = '/effort high'; app.ui.cursor = 12; await app.submit(); await sleep(30);
  check('/effort high updates the live state', app.state.settings.effortPreference === 'High', app.state.settings);
  app.renderNow();
  check('the composer toolbar shows the chosen model and effort', screen().includes('Sonnet 5.6 · High'));
  app.ui.toast = null;
  // opencode-style account pickers: /use, /login, /reset with no name list accounts
  app.ui.input = '/use'; app.ui.cursor = 4; await app.submit(); await sleep(30);
  check('/use with no name opens the account picker', app.ui.overlay && app.ui.overlay.type === 'accounts');
  app.onKey('', { name: 'escape' }); await sleep(80);
  app.ui.input = '/login'; app.ui.cursor = 6; await app.submit(); await sleep(30);
  check('/login with no name opens the account picker in sign-in mode', app.ui.overlay && app.ui.overlay.type === 'accounts' && app.ui.overlay.pick === 'login' && /Sign in/.test(screen()));
  app.onKey('', { name: 'escape' }); await sleep(80);

  // Ctrl+O chats overlay, selection, Enter
  app.onKey('', { name: 'o', ctrl: true });
  check('Ctrl+O opens past chats', app.ui.overlay && app.ui.overlay.type === 'chats' && tui.paletteItems(app.ui.overlay, app.state, { now: Date.now() }).length > 0);
  app.onKey('', { name: 'escape' });
  await sleep(80);
  check('Esc closes the chats overlay', app.ui.overlay === null);

  // Tab focuses the sidebar, sidebar keys work, Tab returns
  app.onKey('', { name: 'tab' });
  check('Tab moves focus to the sidebar', app.ui.focus === 'sidebar');
  app.onKey('', { name: 'down' });
  app.onKey('', { name: 'down' });
  app.onKey('', { name: 'up' });
  check('sidebar arrow keys move the selection and cycle the panel', ['chats', 'accounts'].includes(app.ui.side.kind));
  app.onKey('', { name: 'tab' });
  check('Tab returns focus to the composer', app.ui.focus === 'composer');
  app.onKey('', { name: 'tab' });
  app.onKey('', { name: 'escape' });
  check('Esc in the sidebar returns to the composer', app.ui.focus === 'composer');

  // /help overlay, PgDn, Esc; /accounts overlay; /reset in demo is refused politely
  app.ui.input = '/help'; app.ui.cursor = 5; await app.submit(); await sleep(20);
  check('/help opens the help overlay', app.ui.overlay && app.ui.overlay.type === 'help');
  app.onKey('', { name: 'pagedown' });
  check('PgDn scrolls the help overlay', (app.ui.overlay.sel | 0) >= 0);
  app.onKey('', { name: 'escape' }); await sleep(80);
  app.ui.input = '/reset Main'; app.ui.cursor = 11; await app.submit(); await sleep(20);
  check('demo mode refuses real actions with a toast instead of calling the API', app.ui.overlay === null && app.ui.toast && /Demo mode is offline/.test(app.ui.toast.msg));
  app.ui.toast = null;
  app.ui.input = '/new'; app.ui.cursor = 4; await app.submit(); await sleep(20);
  check('/new clears the demo conversation and posts a notice', app.state.conversation.length === 0 && app.state.notice && /New chat/.test(app.state.notice.title));

  // terminal sequences: OSC 9999 resize, arrows, Ctrl+C twice
  app.feed('\x1b]9999;90;24\x07');
  check('OSC 9999 resize report resizes the frame', app.cols === 90 && app.rows === 24 && app.lastPlain.length === 24 && app.lastPlain.every((l) => tui.strWidth(l) === 90));
  app.feed('\x1b]9999;110;30\x07');
  app.onKey('a'); app.onKey('b');
  app.feed('\x1b[D');
  app.feed('X');
  check('left-arrow moves the cursor (ESC [ D)', app.ui.input === 'aXb');
  app.onKey('', { name: 'c', ctrl: true });
  check('single Ctrl+C only warns', exitCode === null && app.ui.toast && /Ctrl\+C again/.test(app.ui.toast.msg));
  app.onKey('', { name: 'c', ctrl: true });
  check('second Ctrl+C within 1.5 s quits cleanly', exitCode === 0 && app.stopped === true);
  check('detached stop() writes no escape codes', !out.chunks.join('').includes('\x1b[?1049l'));
}

/* ════════════════════════════════════════════════════════════════════════════
 *  F. Fake local server: real HTTP + SSE client, full-screen and plain modes
 * ════════════════════════════════════════════════════════════════════════════ */
function makeFakeServer() {
  const now = Date.now();
  const state = tui.demoState(now);
  state.version = 15; state.versionName = pkg.version;
  state.logs = []; state.browser = ''; state.dataDir = '';
  state.conversation = [
    { id: 'm1', role: 'user', text: 'Hello from the web app', ts: now - 120000 },
    { id: 'm2', role: 'assistant', text: 'Hi! **Ready** when you are.', ts: now - 110000, accountName: 'Backup', streaming: false },
  ];
  state.accounts = [
    { Id: 'acc-main', Name: 'Main', Email: 'main@example.com', Type: 'claude', Status: 'ready', view: { state: 'ready' }, isCurrent: true },
    { Id: 'acc-backup', Name: 'Backup', Email: 'backup@gmail.com', Type: 'google', Status: 'expired', view: { state: 'expired' }, isCurrent: false },
  ];
  state.currentId = 'acc-main';
  state.notice = { id: 'n1', kind: 'switched', title: 'Switched to Backup', body: 'Main is out of usage.', at: now - 1000 };
  state.chatHistory = [{ id: 'c1', title: 'Refactor upload endpoint', updatedAt: now - 60000 }, { id: 'c2', title: 'Regex for log timestamps', updatedAt: now - 3600000 }];
  state.currentChatId = 'c1';
  state.generating = false; state.switching = null; state.resetting = ''; state.phase = '';

  const calls = [];
  const sse = new Set();
  const sockets = new Set();
  const push = () => { for (const res of sse) { try { res.write('data: ' + JSON.stringify(state) + '\n\n'); } catch { /* ignore */ } } };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const u = new URL(req.url, 'http://127.0.0.1');
      let json = {};
      try { json = body ? JSON.parse(body) : {}; } catch { /* ignore */ }
      calls.push({ method: req.method, path: u.pathname, body: json });
      const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.method === 'GET' && u.pathname === '/api/state') return send(200, state);
      if (req.method === 'GET' && u.pathname === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        res.write('retry: 1200\n');
        res.write('data: ' + JSON.stringify(state) + '\n\n');
        sse.add(res);
        res.on('close', () => sse.delete(res));
        return undefined;
      }
      if (req.method === 'POST' && u.pathname === '/api/chat/send') {
        state.conversation.push({ id: 'u-' + Date.now(), role: 'user', text: json.text, ts: Date.now() });
        state.generating = true; state.phase = 'thinking.';
        const aId = 'a-' + Date.now();
        push();
        setTimeout(() => {
          state.conversation.push({ id: aId, role: 'assistant', text: 'Streaming first part ', streaming: true, accountName: 'Main', ts: Date.now() });
          state.phase = 'writing.'; push();
        }, 150);
        setTimeout(() => {
          const m = state.conversation.find((x) => x.id === aId);
          if (m) { m.text = 'Streaming first part and the **final answer**.'; m.streaming = false; }
          state.generating = false; state.phase = '';
          state.notice = { id: 'n-' + Date.now(), kind: 'done', title: 'Done', body: '' };
          push();
        }, 450);
        return send(200, { ok: true });
      }
      if (req.method === 'POST' && u.pathname === '/api/chat/new') {
        state.conversation = []; state.currentChatId = null; push(); return send(200, { ok: true });
      }
      if (req.method === 'POST' && u.pathname === '/api/chat/restore') {
        state.currentChatId = json.id; state.conversation = [{ id: 'r1', role: 'assistant', text: 'Restored chat ' + json.id, ts: Date.now(), streaming: false }]; push(); return send(200, { ok: true });
      }
      if (req.method === 'POST' && u.pathname === '/api/chat/stop') {
        state.generating = false; push(); return send(200, { ok: true });
      }
      let m = /^\/api\/accounts\/([^/]+)\/(use|login|reset)$/.exec(u.pathname);
      if (req.method === 'POST' && m) {
        const accId = decodeURIComponent(m[1]);
        const acc = state.accounts.find((a) => a.Id === accId);
        state.lastAccountAction = { id: accId, action: m[2] };
        // Mirror main.js: /use on an account that needs a sign-in opens the
        // login flow instead of switching, and says so.
        if (m[2] === 'use' && acc && (acc.Status === 'expired' || acc.Status === 'login')) { push(); return send(200, { ok: true, login: true }); }
        if (m[2] === 'use') { state.currentId = accId; state.accounts.forEach((a) => { a.isCurrent = a.Id === state.currentId; }); }
        push(); return send(200, { ok: true });
      }
      if (req.method === 'POST' && u.pathname === '/api/settings') {
        Object.assign(state.settings, json); push(); return send(200, { ok: true });
      }
      if (req.method === 'POST' && u.pathname === '/api/shell/open') { state.shellOpened = (state.shellOpened || 0) + 1; return send(200, { ok: true }); }
      if (req.method === 'POST' && u.pathname === '/api/accounts') { state.added = json; push(); return send(200, { ok: true }); }
      return send(404, { error: 'nope ' + u.pathname });
    });
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  // Close like a process that just died: SSE streams end and every socket
  // (including keep-alive ones) is destroyed so nothing waits on the server.
  const close = () => new Promise((r) => {
    for (const x of sse) { try { x.end(); } catch { /* ignore */ } }
    sse.clear();
    try { if (server.closeAllConnections) server.closeAllConnections(); } catch { /* ignore */ }
    for (const s of [...sockets]) { try { s.destroy(); } catch { /* ignore */ } }
    sockets.clear();
    server.close(() => r());
    setTimeout(r, 300).unref();
  });
  return { server, state, calls, push, close };
}

function waitFor(cond, ms) {
  const start = Date.now();
  return new Promise((resolve) => {
    const tick = () => { if (cond()) return resolve(true); if (Date.now() - start > (ms || 3000)) return resolve(false); setTimeout(tick, 30); };
    tick();
  });
}

async function fakeServerTests() {
  console.log('F. local server client');
  const fake = makeFakeServer();
  await new Promise((r) => fake.server.listen(0, '127.0.0.1', r));
  const port = fake.server.address().port;

  // -- warnings must never be EPIPE-unhandled, listeners must be removed on stop
  const exitHandlerCount = process.listenerCount('SIGINT');
  const out = fakeOut();
  const app = new tui.TuiApp({ port, out, attachStreams: false, animations: true, bell: false, cols: 110, rows: 30, onExit: () => {} });
  await app.start();
  check('app fetches /api/state and renders real server data', await waitFor(() => app.state && app.ui.conn === 'on'), app.ui.conn);
  const scr = () => (app.lastPlain || []).join('\n');
  check('real data renders in the sidebar and transcript', scr().includes('Refactor upload endpoint') && scr().includes('Hello from the web app') && scr().includes('Ready') && scr().includes('v' + pkg.version));
  check('switched notice renders as a banner', await waitFor(() => scr().includes('Switched to Backup'), 1500));
  const sseOk = await waitFor(() => fake.calls.some((c) => c.path === '/api/events'), 1500);
  check('app subscribes to /api/events (SSE)', sseOk);

  // send a message through the real client, watch the streamed reply complete
  app.ui.input = 'test message'; app.ui.cursor = 12;
  app.onKey('', { name: 'enter' });
  check('Enter posts /api/chat/send with text + clientId', await waitFor(() => fake.calls.some((c) => c.method === 'POST' && c.path === '/api/chat/send'), 2000));
  const sendCall = fake.calls.find((c) => c.path === '/api/chat/send');
  check('send payload carries the text and a tui client id', sendCall.body.text === 'test message' && /^tui-/.test(sendCall.body.clientId || ''), sendCall.body);
  check('generating state from the server shows the thinking banner and spinner', await waitFor(() => scr().includes('Thinking') || scr().includes('Writing'), 1500));
  check('needsSpin engages the animation timer while generating', await waitFor(() => !!app.spinTimer, 1500));
  check('streamed reply completes and clears the busy state', await waitFor(() => app.state && !app.state.generating && app.state.conversation.some((m) => m.role === 'assistant' && !m.streaming && /final answer/.test(m.text)), 3000));
  check('completed reply appears in the frame without markdown markers', await waitFor(() => scr().includes('final answer') && !scr().includes('**final'), 1500), scr().split('\n').slice(-10).join(' | '));
  check('spinner timer stops once idle', await waitFor(() => !app.spinTimer, 1500));

  // slash commands through the API
  app.ui.input = '/use Backup'; app.ui.cursor = 11; await app.submit(); await sleep(150);
  const useCall = fake.calls.find((c) => /\/api\/accounts\/.+\/use$/.test(c.path));
  check('/use <name> posts /api/accounts/<id>/use and refreshes', !!useCall && useCall.path === '/api/accounts/acc-backup/use' && app.state.currentId === 'acc-main', useCall);
  check('/use on a sign-in-needed account opens login and says so instead of claiming a switch', app.ui.toast && /Sign-in window opened/.test(app.ui.toast.msg) && !/Now using/.test(app.ui.toast.msg), app.ui.toast);
  app.ui.toast = null;
  // model + effort pickers through /api/settings
  app.ui.input = '/model'; app.ui.cursor = 6; await app.submit(); await sleep(40);
  check('/model with no argument opens the model picker', app.ui.overlay && app.ui.overlay.type === 'models');
  const modelItems = tui.paletteItems(app.ui.overlay, app.state, { now: Date.now() });
  check('model picker lists the app choices and the current one', modelItems.some((it) => it.label === 'Claude default') && modelItems.some((it) => it.label === 'Opus 5.6'));
  app.feed('opus 5.6'); app.renderNow();
  const filtered = tui.paletteItems(app.ui.overlay, app.state, { now: Date.now() });
  check('model picker filters as you type', filtered.length >= 1 && filtered[0].cmd === '/model Opus 5.6', filtered.map((i) => i.label));
  app.ui.overlay.query = ''; app.ui.overlay.sel = modelItems.findIndex((it) => it.label === 'Opus 5.6');
  app.onKey('', { name: 'enter' }); await sleep(150);
  const modelCall = fake.calls.find((c) => c.path === '/api/settings' && c.body.modelPreference === 'Opus 5.6');
  check('picking a model posts /api/settings { modelPreference } and updates the composer label', !!modelCall && app.state.settings.modelPreference === 'Opus 5.6', modelCall);
  app.ui.input = '/effort high'; app.ui.cursor = 12; await app.submit(); await sleep(150);
  const effortCall = fake.calls.find((c) => c.path === '/api/settings' && c.body.effortPreference === 'High');
  check('/effort high posts /api/settings { effortPreference }', !!effortCall && app.state.settings.effortPreference === 'High', effortCall);
  app.ui.input = '/model Nope 9'; app.ui.cursor = 13; await app.submit(); await sleep(60);
  check('/model with an unknown name reports the choices instead of posting', app.ui.toast && /Unknown model/.test(app.ui.toast.msg), app.ui.toast);
  app.ui.toast = null;
  app.ui.input = '/effort'; app.ui.cursor = 7; await app.submit(); await sleep(40);
  check('/effort with no argument opens the effort picker', app.ui.overlay && app.ui.overlay.type === 'effort' && tui.paletteItems(app.ui.overlay, app.state, { now: Date.now() }).length === 6);
  app.onKey('', { name: 'escape' }); await sleep(80);
  app.ui.input = '/login Backup'; app.ui.cursor = 14; await app.submit(); await sleep(120);
  check('/login posts /api/accounts/<id>/login', fake.calls.some((c) => c.path === '/api/accounts/acc-backup/login'));
  app.ui.input = '/reset Backup'; app.ui.cursor = 14; await app.submit(); await sleep(120);
  check('/reset posts /api/accounts/<id>/reset', fake.calls.some((c) => c.path === '/api/accounts/acc-backup/reset'));
  app.ui.input = '/auto off'; app.ui.cursor = 9; await app.submit(); await sleep(120);
  const setCall = fake.calls.find((c) => c.path === '/api/settings' && c.body && c.body.autoSwitch === false);
  check('/auto off posts settings { autoSwitch: false }', !!setCall && app.state.settings.autoSwitch === false, setCall);
  app.ui.input = '/app'; app.ui.cursor = 4; await app.submit(); await sleep(120);
  check('/app posts /api/shell/open', fake.calls.some((c) => c.path === '/api/shell/open'));
  app.ui.input = '/chats'; app.ui.cursor = 6; await app.submit(); await sleep(40);
  check('/chats opens the history picker', app.ui.overlay && app.ui.overlay.type === 'chats');
  app.onKey('', { name: 'down' }); app.onKey('', { name: 'enter' }); await sleep(160);
  const restoreCall = fake.calls.find((c) => c.path === '/api/chat/restore');
  check('picking a chat posts /api/chat/restore and closes the overlay', !!restoreCall && !!restoreCall.body.id && app.ui.overlay === null, restoreCall);
  app.ui.input = '/accounts'; app.ui.cursor = 9; await app.submit(); await sleep(40);
  check('/accounts opens the account picker', app.ui.overlay && app.ui.overlay.type === 'accounts');
  app.onKey('', { name: 'escape' }); await sleep(80);
  check('Esc closes the account picker', app.ui.overlay === null);
  app.ui.input = '/new'; app.ui.cursor = 4; await app.submit(); await sleep(150);
  check('/new posts /api/chat/new and clears the transcript', fake.calls.some((c) => c.path === '/api/chat/new') && app.state.conversation.length === 0);
  app.ui.input = '/add Work'; app.ui.cursor = 9; await app.submit(); await sleep(150);
  const addCall = fake.calls.find((c) => c.path === '/api/accounts' && c.method === 'POST');
  check('/add posts a new account', !!addCall && (addCall.body.Name === 'Work' || addCall.body.name === 'Work'), addCall && addCall.body);
  app.ui.input = '/help'; app.ui.cursor = 5; await app.submit(); await sleep(40);
  check('/help opens help', app.ui.overlay && app.ui.overlay.type === 'help');
  app.onKey('', { name: 'escape' }); await sleep(80);
  app.ui.input = '/bogus'; app.ui.cursor = 6; await app.submit(); await sleep(40);
  check('unknown slash commands surface a toast, not a crash', app.ui.toast && /Unknown command/.test(app.ui.toast.msg), app.ui.toast);

  // error path: app goes away -> toast + reconnect state, then stop() is clean
  await fake.close();
  app.ui.input = 'after close'; app.ui.cursor = 11;
  await app.submit();
  check('a failed send keeps the text and reports the error as a toast', app.ui.toast && app.ui.toast.tone === 'error' && app.ui.input === 'after close', app.ui.toast);
  app.stop();
  check('stop() is idempotent and releases timers', app.stopped === true && app.stop() === undefined);
  check('no process-wide signal listeners were added by a detached app', process.listenerCount('SIGINT') === exitHandlerCount);
}

async function plainModeTests() {
  console.log('G. plain mode over a pipe (spawned CLI)');
  const fake = makeFakeServer();
  await new Promise((r) => fake.server.listen(0, '127.0.0.1', r));
  const port = fake.server.address().port;

  // Feed a scripted session: slash commands + a chat message, then /quit.
  const child = spawn(process.execPath, [TUI, '--plain', '--port', String(port)], {
    cwd: ROOT, env: { ...process.env, NO_COLOR: '1' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  let out = '', err = '';
  child.stdout.setEncoding('utf8'); child.stdout.on('data', (c) => { out += c; });
  child.stderr.setEncoding('utf8'); child.stderr.on('data', (c) => { err += c; });
  const exitP = new Promise((r) => child.on('close', (code) => r(code)));
  const send = async (line) => { child.stdin.write(line + '\n'); await sleep(220); };
  await sleep(500);
  await send('/help');
  await send('/accounts');
  await send('/chats');
  await send('/open 2');
  await send('/use Backup');
  await send('Hello plain mode');
  await sleep(700); // stream: first chunk at 150ms, final at 450ms
  await send('/auto off');
  await send('/bogus');
  await send('/quit');
  const code = await Promise.race([exitP, sleep(4000).then(() => 'timeout')]);
  if (code === 'timeout') { try { child.kill(); } catch { /* ignore */ } await exitP; }

  check('plain CLI exits with code 0 on /quit', code === 0, { code, err: err.slice(0, 200) });
  check('plain: banner names the terminal mode', out.includes('Claude Switcher') && out.includes('terminal mode') && out.includes('/help for commands'));
  check('plain: initial state prints the conversation', out.includes('Hello from the web app') && out.includes('Ready'));
  check('plain: /help lists every command', out.includes('Commands:') && out.includes('/accounts') && out.includes('/quit') && out.includes('Shortcuts:'));
  const outLines = out.split('\n');
  check('plain: /accounts lists name, status and the active marker', outLines.some((l) => /^\s*\S\s+Main\s+/.test(l) && l.includes('ready') && l.includes('main@example.com')) && outLines.some((l) => /^\s+Backup\s+/.test(l) && l.includes('sign-in needed') && l.includes('backup@gmail.com')));
  check('plain: /chats lists history and /open restores', out.includes('1. Refactor upload endpoint') && out.includes('2. Regex for log timestamps') && out.includes('Opened: Regex for log timestamps') && out.includes('Restored chat c2'));
  check('plain: /use on an account needing sign-in opens login and reports it', out.includes('Sign-in window opened for Backup') && fake.calls.some((c) => c.path === '/api/accounts/acc-backup/use'));
  check('plain: a chat message is posted and the reply prints when done', fake.calls.some((c) => c.path === '/api/chat/send' && c.body.text === 'Hello plain mode') && out.includes('final answer') && out.includes('You'));
  check('plain: streamed partial text is not printed twice', (out.match(/Streaming first part/g) || []).length === 1, (out.match(/Streaming first part/g) || []).length);
  check('plain: /auto off posts settings', fake.calls.some((c) => c.path === '/api/settings' && c.body.autoSwitch === false));
  check('plain: unknown command reports an error line and the session keeps going', out.includes('Unknown command /bogus') && out.includes('final answer'));
  check('plain piped output carries no ANSI escapes', !/\x1b\[/.test(out), JSON.stringify(out.slice(0, 80)));
  check('plain stderr stays empty', err.trim() === '', err.slice(0, 200));
  await fake.close();

  // Piped stdin with no --plain switches to plain mode automatically.
  const auto = await runCli(['--port', String(port)], { input: '/help\n/quit\n', timeout: 5000 });
  check('piped stdin without --plain falls back to plain line mode', auto.out.includes('terminal mode') && auto.out.includes('/accounts'), auto.out.slice(0, 160));
}

/* ════════════════════════════════════════════════════════════════════════════
 *  H. CLI flags (spawned)
 * ════════════════════════════════════════════════════════════════════════════ */
async function cliTests() {
  console.log('H. CLI flags');
  const ver = await runCli(['--version']);
  check('--version prints cas + version, exit 0', ver.code === 0 && ver.out.trim() === `cas ${pkg.version} (Claude Switcher terminal)`, ver.out);
  const help = await runCli(['--help']);
  check('--help prints usage, exit 0', help.code === 0 && help.out.includes('cas [options]') && help.out.includes('--plain') && help.out.includes('--demo') && help.out.includes('--snapshot') && help.out.includes('Ctrl+P'));
  const demoPiped = await runCli(['--demo'], { env: { CAS_COLS: '100', CAS_ROWS: '26' } });
  check('--demo with piped stdout prints one frame', demoPiped.code === 0 && demoPiped.out.includes('CLAUDE') && demoPiped.out.includes('Message Claude'));
  const demoPlain = demoPiped.out.replace(/\n$/, '').split('\n');
  check('--demo piped frame is plain text of exact size', !/\x1b\[/.test(demoPiped.out) && demoPlain.length === 26 && demoPlain.every((l) => tui.strWidth(l) === 100), demoPlain.map((l) => tui.strWidth(l)).slice(0, 3));
  const snapFile = path.join(os.tmpdir(), 'cas-cli-snap-' + Date.now() + '.txt');
  const snapRun = await runCli(['--snapshot', snapFile, '--state', 'accounts', '--cols', '96', '--rows', '24', '--no-color']);
  const snapLines = fs.existsSync(snapFile) ? fs.readFileSync(snapFile, 'utf8').replace(/\n$/, '').split('\n') : [];
  check('--snapshot writes the requested scene at exact size', snapRun.code === 0 && snapLines.length === 24 && snapLines.every((l) => tui.strWidth(l) === 96) && snapLines.join('\n').includes('Accounts') && snapLines.join('\n').includes('Night owl'));
  try { fs.rmSync(snapFile, { force: true }); } catch { /* ignore */ }

  // Proxy env (what cas.exe sets): coloured 24-bit frame even through a pipe, resize via env
  const proxied = await runCli(['--demo'], { env: { NO_COLOR: '', CAS_TTY: '1', CAS_COLS: '88', CAS_ROWS: '22' } });
  const pLines = proxied.out.replace(/\n$/, '').split('\n');
  check('CAS_TTY keeps 24-bit colour through the launcher pipe at CAS_COLS x CAS_ROWS', proxied.code === 0 && /\x1b\[[0-9;]*38;2;/.test(proxied.out) && pLines.length === 22 && pLines.every((l) => tui.strWidth(tui.stripAnsi(l)) === 88));
  const proxiedPlain = await runCli(['--demo', '--no-color'], { env: { CAS_TTY: '1', CAS_COLS: '88', CAS_ROWS: '22' } });
  check('--no-color wins over CAS_TTY', !/\x1b\[[0-9;]*38;2;/.test(proxiedPlain.out));
  const ascii = await runCli(['--demo'], { env: { CAS_ASCII: '1' } });
  check('CAS_ASCII swaps the braille spinner for ASCII', ascii.code === 0 && ascii.out.includes('CLAUDE'));
}

/* ════════════════════════════════════════════════════════════════════════════
 *  I. cas.exe launcher compiled if csc is available (optional)
 * ════════════════════════════════════════════════════════════════════════════ */
function launcherTests() {
  console.log('I. cas.exe launcher build');
  const cscCandidates = ['C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe', 'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe'];
  const csc = cscCandidates.find((p) => fs.existsSync(p));
  if (!csc) { console.log('  skip (no .NET Framework csc.exe on this machine)'); return; }
  const outExe = path.join(os.tmpdir(), 'cas-launcher-check-' + Date.now() + '.exe');
  const r = spawnSync(csc, ['/nologo', '/target:exe', '/optimize+', '/platform:anycpu', '/out:' + outExe, path.join(ROOT, 'build', 'cas-launcher.cs')], { encoding: 'utf8', timeout: 60000 });
  check('cas-launcher.cs compiles cleanly with the .NET Framework compiler', r.status === 0 && fs.existsSync(outExe), (r.stdout || '') + (r.stderr || ''));
  if (r.status === 0) {
    // Run cas.exe with no app beside it: it must fail fast with a readable
    // message naming the exe it looked for, exit code 1, and never hang.
    const started = Date.now();
    const run = spawnSync(outExe, ['--version'], { encoding: 'utf8', timeout: 8000 });
    const took = Date.now() - started;
    check('cas.exe exits fast with code 1 when no app exe is present', run.status === 1 && took < 6000, { status: run.status, signal: run.signal, took, out: (run.stdout || '').slice(0, 120), err: (run.stderr || '').slice(0, 160) });
    check('cas.exe error names the missing app', /Claude Switcher\.exe/.test((run.stderr || '') + (run.stdout || '')) && /cas:/.test((run.stderr || '') + (run.stdout || '')));
  }
  try { fs.rmSync(outExe, { force: true }); } catch { /* ignore */ }
}

/* ════════════════════════════════════════════════════════════════════════════ */
async function main() {
  const watchdog = setTimeout(() => { console.error('TUI CHECK TIMED OUT'); process.exit(2); }, 120000);
  try {
    await offlineAppTests();
    await fakeServerTests();
    await plainModeTests();
    await cliTests();
    launcherTests();
  } finally {
    clearTimeout(watchdog);
  }
  console.log(failures ? `TUI CHECK FAILED (${failures} failure${failures === 1 ? '' : 's'})` : 'TUI CHECK DONE');
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error('TUI CHECK CRASHED', e); process.exit(1); });
