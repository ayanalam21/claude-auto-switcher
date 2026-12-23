Claude Switcher 2.4.1 - Lite
==================================

This is the tiny version meant for sharing with friends (it fits in a Discord
upload). It is the same app as the full .exe, just packaged small:

  - Claude Switcher.exe   a small launcher with the app inside
  - cas.exe                    the terminal interface: run `cas` from a
                               PowerShell / Windows Terminal window in this
                               folder for the full chat in the console
  - On the FIRST run it downloads the Node.js runtime once (about 30 MB) into
    %LOCALAPPDATA%\ClaudeSwitcher\runtime, then starts the app. Needs internet
    for that first run only (you need internet for Claude anyway).
  - Everything else is identical: same chat window, same accounts, same data
    folder as the full version (%LOCALAPPDATA%\ClaudeSwitcher). Terminal mode
    works the same: cas, cas --plain, cas --demo, cas --help.

WHAT IT DOES
------------
Its own chat window for Claude, with several accounts behind it. Each account
lives in a separate Chrome profile; you chat in the app's window, and when the
active account runs out of usage (or its sign-in expires) the app automatically
moves to your next account, carries the whole conversation over and keeps going
without you re-explaining anything.

QUICK START
-----------
1. Unzip everything, then double-click "Claude Switcher.exe".
   - Windows SmartScreen may warn because the file is unsigned: click
     "More info" -> "Run anyway".
   - First run shows a small progress window while the runtime downloads.
   - The app window then opens (chromeless, titled "Claude Switcher").
2. On first run the "Add account" box pops up:
     * Label: anything you like ("Main", "Backup", "Work"...)
     * Email: optional, just for your reference
     * Sign-in type: "Claude email" or "Google account"
   Click "Add & sign in". A Chrome window opens at claude.ai:
     - Claude email: sign in with the login code sent to your inbox.
     - Google account: click "Continue with Google" and pick the account.
   When sign-in completes, that window closes by itself and the account turns
   "Ready" in the sidebar.
3. Add your other accounts the same way (+ Add account in the sidebar).
4. Make sure the account you want to chat with is the active one (highlighted),
   type in the message box and press Enter.
5. When the active account hits a usage limit or its login expires:
     - the app saves the conversation,
     - marks that account "Limited" (with its reset time) or "Needs login",
     - switches to the next available account,
     - opens a fresh chat there and sends the conversation history plus your
       pending message as a handoff, so Claude picks up where it left off.
   The answer simply appears in the same chat window.
   If every account is out of usage, your message waits and goes out by itself
   as soon as a limit resets.

THE WINDOW
----------
Left sidebar
  - Claude logo +       The two small icons beside the wordmark open the account
    account popover     picker (people icon) and Settings (gear). You can also
                        click the account button at the bottom of the sidebar or
                        the status pill in the top bar.
  - + New chat          Starts a fresh conversation. Every older chat is kept
                        under "Chats and tasks" - nothing is ever deleted.
  - Search              Opens a search box that filters previous chats as you
                        type (Esc or the X clears it).
  - Accounts            Shows how many accounts you have; click to open the
                        account picker popover. Each row shows the account name,
                        Ready / Limited / Needs login / Signing in badge, and
                        hover actions (edit pencil, remove trash). "Sign in"
                        re-opens the sign-in window; "Reset limit" clears the
                        limited flag; "+ Add account" sits at the bottom.
  - Auto-switch         On = move to the next account automatically by itself.
                        Off = keep the current account until you send something.
  - Connectors          Opens Connectors & plugins: add remote MCP servers as
                        connectors, and save /commands as prompt plugins. Also
                        reachable from Settings > App & data > Manage.
  - Activity            Everything the app has been doing (also the clock icon
                        in the top bar).
  - Localhost           Opens the custom localhost web page in your normal
                        browser (http://127.0.0.1:8787/local). It shows live
                        server status, accounts, current chat preview, previous
                        chats (click one to open it in the chat UI) and activity,
                        with an "Open chat UI" button to use the full chat in
                        the browser as well.
  - Chats and tasks     Your previous chats, newest first. Click one to reopen
                        it (the current chat is saved back into the list). The
                        little sort icon flips oldest/newest first; the chevron
                        collapses the section; "View all" shows the whole list.
  - Bottom account      Current account avatar + name. Click it for the account
    button              picker popover.

Top bar
  - Chat title (blank on a new chat).
  - Account & status pill in the centre ("Main · Ready" / "Switching…").
  - Activity log button on the right.
  - A thin accent loading bar under the bar while Claude is starting a reply.

Message box
  - Enter sends, Shift+Enter makes a new line.
  - While Claude answers the send button becomes Stop. Sending is blocked
    while a chat is opening, so a new/restored chat can never race the next
    message (Ctrl+Shift+O also starts a new chat).
  - Empty chats show a greeting, the composer and small prompt starters
    (Write, Explain, Debug, Summarize, Plan) that fill in a starting prompt.
  - A thin loading bar shows while Claude is starting a reply (or accounts
    are switching / a chat is opening). When the reply lands a "Done" chime +
    voice says Done (sound choice in Settings: Chime + say "Done", Chime only,
    Silent).
  - Attach photos, videos (MP4 etc.), audio, PDFs or any file with the + button,
    by pasting an image, or by dropping the file onto the window.
    Images open in a lightbox, videos play inline with a Download button;
    replies with code blocks or downloadable file links get quick Download
    chips, and every reply has a "Download reply" button. Everything is saved
    into your download folder.
  - Model menu: pick the Claude model / effort for the next messages.
  - Gear icon opens Settings:
      * Background: Clean white (default), Claude warm charcoal + terracotta,
        Warm paper, Blue slate, Moss, Dusty rose, 9 dark room scenes, any
        custom colour, or your own image (PNG/JPG/WebP/GIF/BMP/AVIF, 12 MB).
        Custom colours open a built-in colour studio with a saturation/
        brightness pad, hue slider, hex field and palette.
      * Dim and Blur sliders for the background.
      * Accent, sidebar & logo colour: Auto (picked from the background or
        custom colour), swatches, or your own accent from the colour studio.
      * Animations: Full, Subtle or Off. Glass theme blur stays at 2px or less.
      * Sound: when Claude finishes (Chime + say "Done", Chime only, Silent)
        and a toggle for soft interface sounds. Desktop notifications are a
        separate toggle.
      * App & data: open the data folder, export or import settings.
      * Switching & handoff: "Continue in a new chat after switching" opens a
        fresh chat on the next account and carries the conversation over by
        itself when an account runs out; "Save a handoff copy" writes a .md
        file with the transcript and prompt into your download folder.
      * Downloads: choose the folder that downloads are saved to (empty uses
        your Downloads folder), with an Open folder button.
      * Handoff & limits: history length, fallback cooldown, check interval,
        what to do on expired login, and the handoff message templates.

CONNECTORS & PLUGINS
--------------------
Connectors (remote MCP servers: Streamable HTTP or legacy SSE; no auth, bearer
token or one custom header) are added under Connectors in the sidebar. Saving
checks the server and lists its tools; Refresh re-lists, the switch pauses or
resumes, Edit changes URL/name/auth and Delete removes it. Enabled connectors
are bridged through the chat: Claude receives the tool list with each prompt
and asks for a call with a cas-tool JSON block; the app runs the MCP call and
sends the result back, up to 3 rounds. Tokens stay in connectors.json on this
PC and are never shown in the UI again.

Plugins are saved prompts behind a /command. Add one on the Plugins tab; use
{{args}} where text typed after the command should go (otherwise it is
appended). Type / in the message box to pick a plugin with the arrow keys,
Tab/Enter to complete, Esc to close. The chat keeps the /command text and
Claude receives the expanded prompt.

REQUIREMENTS
------------
- Windows 10 or 11, 64-bit.
- Google Chrome (recommended) or Microsoft Edge.
- Internet connection (first run downloads the ~30 MB runtime; Claude needs it).

GOOD TO KNOW
------------
- All data stays on this PC in %LOCALAPPDATA%\ClaudeSwitcher
  (accounts.json, switcher-config.json, conversation.json, chat-history.json,
  connectors.json, uploads\, themes\, runtime\, artifacts\, profiles\, app-shell\).
  Delete that folder to reset everything. No passwords are stored - only the
  browser sessions inside each profile.
- The app talks to its own window over 127.0.0.1:8787 (localhost only). The
  Localhost button opens the custom localhost page at
  http://127.0.0.1:8787/local in your browser.
- If you had an old dark-room scene saved (hall, pool, overcast...) it is
  switched once to the clean white default on upgrade. Custom colours, images
  and accents are kept.
- Warning: rotating accounts to get around usage limits may be treated as abuse
  under Anthropic's terms and can get accounts banned. Use at your own risk.
