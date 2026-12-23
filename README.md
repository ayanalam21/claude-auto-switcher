# Claude Switcher

Your own Claude chat window with automatic account switching. A replacement for the old one-click `Claude Switcher.exe`, rebuilt as its own chat client.

![Claude Switcher — chat with a live HTML artifact preview open beside the conversation](docs/screenshot.png)

| Chat, accounts and auto-switch | Settings and themes |
|---|---|
| ![Chat window with account status and auto-switch notice](docs/screenshot-chat.png) | ![Settings dialog with theme presets](docs/screenshot-settings.png) |

## Install

Open PowerShell and run:

```powershell
irm https://raw.githubusercontent.com/ayanalam21/claude-auto-switcher/main/install.ps1 | iex
```

That downloads the latest release, installs Claude Switcher, and opens it.

- **Custom chat window.** The app opens its own chromeless window (a Chrome `--app` window pointed at the local server) with a conversation view, message box, account sidebar and settings. You never chat on claude.ai directly.
- **Artifacts become real files.** When Claude writes a file in chat (a game, a web page, a script), the app reads the actual file from the chat API, saves it under `%LOCALAPPDATA%\ClaudeSwitcher\artifacts`, and shows a card under Claude's reply. Open docks the file in a split sidebar beside the chat — HTML/images play live in a sandboxed frame on their own loopback origin, other files show their code, and the divider drags to resize (double-click resets). Save writes the file to your download folder. Existing chats in the open window are backfilled automatically.
- **Connectors & plugins.** Add remote MCP servers as connectors in the sidebar (**Connectors**): Streamable HTTP or legacy SSE, no auth / bearer token / one custom header, with a test-and-list step that shows the server's tools. Enabled connectors are bridged through the chat — Claude is told which tools exist and can request a call with a `cas-tool` block; Claude Switcher runs the call against the MCP server and sends the result back for up to 3 rounds, so it works on whichever account is active. **Plugins** are saved prompts behind a `/command` (with `{{args}}` substitution or appended text), picked from a slash menu above the composer. Tokens stay in `connectors.json` under your data folder and are never sent to the UI.
- **Terminal interface (`cas`).** Full-screen chat right in Windows Terminal, PowerShell or cmd, styled like Claude Code: warm charcoal room, coral `#D97757` accent, cream ink, the block-glyph mascot in the sidebar and welcome panel, a `✻` star spinner, a `>` composer with a coral focus border, and "Tips for getting started" beside account status and `cwd`. Every window has a sidebar with chats and accounts, markdown replies with streaming, notice banners, a composer with history, `Ctrl+P` command palette, `Ctrl+O` chat picker, `Tab` sidebar focus and `Esc` to stop/close. `cas` starts the local server headlessly if it is not already running, so the terminal is the whole app; the desktop window is untouched. `cas --plain` is line mode for pipes and scripts (`/use`, `/new`, `/chats`, `/open`, `/auto`, `/app`), `cas --demo` runs offline with sample data. Installed to `%LOCALAPPDATA%\ClaudeSwitcher\app\cas.exe` and added to your user PATH by the installer.

- **Crisp icon and one mark everywhere.** The app, `cas.exe`, the app window and the localhost page share a coral tile with a cream twelve-ray starburst, cut from the 320 px master in `build/logo-sheet.png`. The `.ico` carries native frames at 16, 20, 24, 32, 40, 48, 64, 96, 128 and 256 px (32-bit DIBs up to 48, PNG above; the up-to-48 px frames are re-drawn from the master's geometry so the taskbar, Alt-Tab and Explorer stay sharp at any DPI instead of rescaling one image); `/favicon.ico` serves the same file. In the terminal the mark is a block critter plus `✻` star glyphs.
- **One isolated Chrome profile per account.** Each account runs in a background (headless) Chrome process with its own profile, so sessions never mix. The same data folder as the old switcher is reused (`%LOCALAPPDATA%\ClaudeSwitcher`), so existing signed-in profiles are picked up.
- **Claude email OR Google accounts.** Add an account, pick its type, and a normal Chrome window opens at claude.ai for the one-time sign-in (`Continue with Google` works because it is real, non-automated Chrome). It closes itself once signed in.
- **Auto-switch on usage limit.** The active account's background page is checked every few seconds for usage-limit messages and expired logins. When one appears, the app marks that account as out of usage with its reset time (or a fallback cooldown), moves to the next usable account round-robin, opens a fresh chat there, and sends the conversation transcript plus the pending message as a handoff prompt. The reply streams back into the app's chat window.
- **Clear notices + notifications.** A banner appears under the top bar (with a Windows notification and soft chime) when a reply is done, an account runs out of usage (showing when it resets), every account is out of usage, or the app switches accounts with the handoff. Accounts in the sidebar show “Out of usage · resets <time>”.
- **Glass theme.** Settings → Background includes Glass, which puts vivid tinted glass panels over a sharp copy of your real Windows desktop wallpaper (with a glossy aurora fallback when no wallpaper is available). Panels keep zero blur and carry a soft text halo so every label stays readable over bright wallpapers; only menus, popovers and pop-ups get a whisper of frost.
- **Every control is custom.** No stock browser widgets anywhere: custom Model and Effort dropdowns with roving keyboard focus, custom sliders with live gradient fill, custom switches, custom number steppers, a custom confirmation dialog, floating tooltips (native title attributes are migrated to `data-tip`, so browser popups never appear), button and list ripples, custom video/audio transport bars (no native media controls), custom scrollbars, and a custom colour studio with a hue-faithful picker for every colour, including black, white and greys.
- **Switch portal & motion.** When the app changes accounts it plays a full-screen portal (orbiting rings, warp streaks, account names from → to, live stage, then a “Switched / Ready” beat). Chat switches, account pills, new messages, notices, toasts, downloads and modals all animate, with a reduced-motion path that keeps things calm and still usable. Settings → Animations offers Full / Subtle / Off (in addition to the OS reduced-motion setting), and ambient loops pause while the window is hidden in the background.
- **Update check.** The app asks GitHub for the latest release once on startup (toggle under Settings → App & data) and puts a dot on the gear when a newer version exists. Settings shows your version, the new version with a Copy command button for the installer one-liner, and a Check now button.
- **Data controls.** Settings → App & data can open the data folder, export every setting to `claude-switcher-settings.json` in your download folder, and import one back. Edit account → Clear browser data wipes one account's Chrome profile (cookies, session, cache) and asks for a fresh sign-in without removing the account.
- **Accessibility polish.** Settings, Add/Edit account, the colour studio and confirmation dialogs keep Tab focus inside the open dialog and restore it on close; Escape closes only the topmost popup; notice icons switch between dark and white ink depending on how bright the accent colour is.
- **Self-healing connection.** The UI retries transient fetch failures instead of showing “Failed to fetch”, keeps the event stream alive with heartbeats, and resyncs state after sleep/drops. If Claude's background page drops mid-answer, the app reopens a fresh chat and resends the handoff automatically once.
- **Waiting messages are delivered later.** If every account is out of usage, the message stays pending and is sent automatically when a limit window ends or an account is signed in again.
- **History sync is tracked per account.** The app knows how much of the conversation each live Claude page has seen; only accounts with a fresh page get the handoff prompt, so follow-up messages on the same account are sent as plain messages.
- **Fallback to a normal window.** If headless Chrome can't load or send on claude.ai for an account, the app retries that account in a normal Chrome process (still driven in the background; the UI stays the same).

## Run

Double-click `dist\Claude Switcher.exe` (standalone — no Node install needed, no console window). Or `Claude Switcher.vbs` / `start.cmd` to run from source with Node.

The app opens its own window automatically. Running the exe a second time just brings that window back. The UI is served at `http://127.0.0.1:8787` and is bound to localhost only.

On a fresh machine the first-run "Add account" dialog appears automatically. Existing `accounts.json` and `profiles\` from the old switcher are reused untouched.

## Share it with other people

Send them `Claude Switcher 2.4.6.zip` (about 37 MB) - it contains the exe, `cas.exe` for the terminal mode, and a plain-English `README.txt` quick start. Nothing else to install except Chrome or Edge. For smaller uploads there is also `Claude Switcher 2.4.6-lite.zip`, which fetches the Node runtime on first launch. Their data stays in their own `%LOCALAPPDATA%\ClaudeSwitcher`.

Or send the one-command installer:

```powershell
irm https://raw.githubusercontent.com/ayanalam21/claude-auto-switcher/main/install.ps1 | iex
```

It resolves the latest release, shows a full-terminal 24-bit colour animation (a spinning shaded 3D cube, parallax starfield, comets, binary data rain, a synthwave sun and floor grid, speed/ETA HUD, throughput sparkline and comet-headed progress bar with milestone bursts), then a multi-burst firework + confetti DONE celebration, hyperspace warp interstitials between scenes, an animated install-stage checklist and a READY finale. Installs to `%LOCALAPPDATA%\ClaudeSwitcher\app`, launches the app, and leaves a ready-to-open `Claude Switcher.exe` in the real Downloads folder so it can be opened again from File Explorer without re-running the command. On consoles that cannot render it (redirected output, non-VT terminal, `-NoAnim` or `NO_COLOR`) it falls back to plain progress lines with MB done, percent and ETA. The download retries up to three times and resumes from the partial file with a Range request when the connection drops, keeps the running app open until the new build is downloaded and unpacked, and verifies the release's published `.sha256` checksum when present. Release files are checked by the test gate in `.github/workflows/release.yml` before anything is built or published.

## Tests

```powershell
node test\mock-test.js
node test\feature-check.js
node test\switch-check.js
node test\ui-check.js
node test\motion-check.js
node test\installer-check.js
node test\tui-check.js
node test\connectors-check.js
```

## How the pieces work

| File | Role |
| --- | --- |
| `src/main.js` | Local HTTP server (UI + JSON/SSE API), orchestrator loop, conversation store, account switching, sign-in flow, app-shell window launcher, screenshot-free streaming of replies. |
| `src/claude.js` | Everything that understands claude.ai: limit/expired/login detection, DOM + conversation-API transcript capture, composer typing, send + verify (`typeAndSubmit`), reply streaming (`streamReply`), stop button. |
| `src/cdp.js` | Chrome finder/launcher (headless or visible), debugging ports, raw CDP over Node's built-in `fetch` + `WebSocket`. |
| `src/handoff.js` | Reset-time parsing and the handoff prompt builder (transcript + pending request). |
| `src/connectors.js` | Connectors (remote MCP client over Streamable HTTP / legacy SSE, tool listing, the prompt bridge + `cas-tool` parsing, follow-up prompts) and slash-command plugins; persisted in `connectors.json`. |
| `src/store.js` | Accounts/settings persistence in the old switcher's data folder and `accounts.json` format. |
| `src/ui.html` | The chat client UI: sidebar accounts, conversation thread, composer, activity drawer, add/edit account and settings modals. All controls (dropdowns, sliders, switches, steppers, confirm dialog, tooltips) are custom-drawn. Embedded into the exe at build time. |
| `src/tui.js` | The terminal interface: manual 24-bit colour renderer, full-screen TUI, line mode (`--plain`), demo mode, and snapshot/CLI mode. Plain Node, no dependencies, bundled into the app exe. |
| `build/cas-launcher.cs` / `build/cas.js` | Small C# console launcher (`cas.exe`) that owns the console, forwards keys and resize events (OSC 9999), and runs the app with `--tui`. The app attaches to a copy already serving or boots its server in-process, so the server lives and dies with the terminal. |
| `build/build.js` | esbuild bundle → Node single-executable blob → rcedit icon/version → postject inject → PE subsystem set to Windows GUI (no console window) → compile `cas.exe` → optional code signing → release zip. |
| `build/build-lite.js` | Tiny launcher (downloads the Node runtime on first run) → compile `cas.exe` → optional code signing → lite zip. |
| `build/sign.js` | Optional code signing hook (`CAS_SIGN_PFX` + `CAS_SIGN_PFX_PASSWORD` with signtool, or `CAS_SIGN_CMD` for Azure Trusted Signing / any provider). Skips with a note when nothing is configured. |
| `build/make-icon.js` | Generates `build/icon.ico` (multi-resolution 16–256 px from `build/logo-sheet.png`) and `src/favicon.js`. |
| `test/mock-test.js` | Offline smoke test against a fake Claude page in headless Chrome (send via Enter and via Send button, reply streaming, DOM scrape, limit detect + reset parsing, ready, login detect). |
| `test/ui-check.js` | Dev-only visual/UI smoke check (spawns the server on a temp data dir and drives the UI in headless Chrome, saving screenshots). |

## Connectors & plugins

Open **Connectors** in the sidebar (or Settings → App & data → **Manage**). The modal has two tabs:

- **Connectors.** **+ Add connector** takes a remote MCP server URL, an optional name, a transport (Auto, Streamable HTTP or SSE) and authentication (None, Bearer token or one custom header). Saving checks the server immediately and lists its tools; **Refresh** re-lists, the switch pauses/resumes, **Edit** changes the URL/name/auth (changing the endpoint or auth clears the cached tool list), and Delete removes it with its saved token. Auto tries Streamable HTTP first and falls back to legacy SSE when the endpoint answers but is not Streamable HTTP.
- **Plugins.** **+ Add plugin** saves a `/command` (letters, numbers, `-`, `_`; 1–32 chars), optional name/description and a prompt. Put `{{args}}` where the text typed after the command should go; without it the text is appended. Type `/` in the message box to pick a plugin with the arrow keys, Tab/Enter to complete, Esc to dismiss. The bubble keeps the typed `/command …`; Claude receives the expanded prompt (the handoff transcript uses the expanded form too).

How the connector bridge works: before a turn, enabled connectors that have never been checked get one automatic tool listing. When any enabled connector has tools, the prompt sent to Claude ends with a `[Claude Switcher connectors]` block listing each tool as `<Connector>__<tool>` with its description and JSON schema, and the rule that a `cas-tool` fenced JSON block calls one. When Claude's reply contains a `cas-tool` block, the main loop runs the MCP `tools/call` against the right server, sends the results back as the next prompt (`<tool_result name="…" status="ok|error">…`) and continues, up to 3 tool rounds per message. The visible reply keeps the text around the tool blocks and hides the blocks themselves. Tool failures, unknown tools, malformed blocks and server errors travel back to Claude as error results so it can explain or retry; connector setup never blocks a normal message. Only `tools/list` and `tools/call` are used over JSON-RPC (initialize + notifications/initialized first), with 20 s request / 45 s call deadlines, a 4 MiB response cap, 200 tools per connector, 80 bridged tools and bounded result sizes.

REST: `GET /api/connectors` (connectors + plugins), `POST /api/connectors`, `POST|PATCH|DELETE /api/connectors/<id>`, `POST /api/connectors/<id>/refresh`, `POST /api/plugins`, `POST|PATCH|DELETE /api/plugins/<id>`. Public views never include the token (`hasToken` only). Connectors and plugins live in `connectors.json` in the data folder.

## Account actions

- **Click an account** in the sidebar to chat with it. Clicking a limited/expired account offers/opens sign-in.
- **Sign in** re-opens the normal Chrome window at claude.ai for that account's profile.
- **Reset limit** clears the limited flag so the account can be tried again.
- **Edit / Remove** appear on hover; Remove also deletes the account's saved browser profile. Edit account also has **Clear browser data** to wipe just that account's profile and force a new sign-in.
- **Auto-switch** (sidebar toggle) controls automatic background switching. Off means the app flags limits/expired logins but stays on the current account until you send a message or click another account.
- **Settings** (gear): background/colour/animation intensity, sound and notifications, auto-update check, switching and handoff behaviour, downloads folder, handoff & limits, data folder / settings export & import, and the handoff templates.

## Data & environment

- Data folder: `%LOCALAPPDATA%\ClaudeSwitcher` (override with `SWITCHER_DATA_DIR`). Contains `accounts.json`, `switcher-config.json`, `conversation.json`, `connectors.json`, `profiles\<accountId>\`, `app-shell\`.
- Port: `8787` (override with `SWITCHER_PORT`; `cas --port <n>` works too).
- Flags: `--no-shell` (don't open the app window), `--tui` (serve and run the terminal interface in this console, started by `cas.exe`), `--tui-server` (headless server only, started by `cas.exe` when no copy is running). `--no-open` is no longer used.
- Terminal: run `cas` in a new PowerShell/Windows Terminal window after installing, or `node src\tui.js` from source. `cas --help` lists the options, `cas --demo` shows sample data offline, `cas --plain` is the line-based mode for pipes/scripts.
- The exe is unsigned unless you configure the signing hook (`CAS_SIGN_PFX` + `CAS_SIGN_PFX_PASSWORD`, or `CAS_SIGN_CMD`), so SmartScreen may warn on other PCs — "More info → Run anyway". The release workflow signs automatically when the matching repository secrets/variables are set (see `GITHUB-RELEASE.md`).
- Account rotation to dodge usage limits is your call — Anthropic's terms may treat multi-account rotation as abuse, so consider yourself warned about bans.

## Build

```powershell
node build\build.js
```

Outputs `dist\Claude Switcher.exe`, `dist\cas.exe`, `dist\README.txt`, and `Downloads\Claude Switcher 2.4.6.zip` (plus `Claude Switcher 2.4.6-lite.zip` from `node build\build-lite.js`).

Code signing is optional: set `CAS_SIGN_PFX` (path to a `.pfx`) and `CAS_SIGN_PFX_PASSWORD`, or set `CAS_SIGN_CMD` to any command template containing `{exe}` (for Azure Trusted Signing via `trusted-signing-cli`, etc.). Without either, the build prints `Code signing skipped` and continues.

Tests:

```powershell
node test\mock-test.js
node test\feature-check.js
node test\switch-check.js
node test\ui-check.js
node test\motion-check.js
node test\installer-check.js
node test\tui-check.js
node test\connectors-check.js
```

Notes:
- `rcedit` must run before the SEA blob is injected (it spins forever on the padded exe).
- After injection `build.js` flips the PE subsystem from console to Windows GUI so double-clicking the exe shows no console window. All `console.log` calls in the app are already guarded because a GUI-subsystem process has no console.
- Close any running `Claude Switcher.exe` (including one started from `dist\`) before rebuilding, otherwise copying `node.exe` over it fails with `EBUSY`.
