Claude Switcher 2.4.3
===========================

Its own chat window for Claude, with several accounts behind it. Each account
lives in a separate Chrome profile; you chat in the app's window, and when the
active account runs out of usage (or its sign-in expires) the app automatically
moves to your next account, carries the whole conversation over and keeps going
without you re-explaining anything.

YOU ONLY EVER SEE ONE APP WINDOW
--------------------------------
Claude chat runs in background browser processes that belong to this app. The
only time a claude.ai browser window opens is once per account, to sign in.
After that everything happens inside the app's own window.

QUICK START
-----------
1. Double-click "Claude Switcher.exe".
   - The app window opens (a clean, chromeless window titled "Claude
     Switcher"). No console window, no browser tabs.
2. On first run the "Add account" box pops up:
     * Label: anything you like ("Main", "Backup", "Work"...)
     * Email: optional, just for your reference
     * Sign-in type: "Claude email" or "Google account"
   Click "Add & sign in". A Chrome window opens at claude.ai:
     - Claude email: sign in with the login code sent to your inbox.
     - Google account: click "Continue with Google" and pick the account.
   When sign-in completes, that window closes by itself and the account turns
   "Ready" in the sidebar.
3. Add your other accounts the same way (the "+ Add account" link in the sidebar).
4. Make sure the account you want to chat with is the active one (highlighted
   in the sidebar). Type in the message box at the bottom and press Enter.
5. When the active account hits a usage limit or its login expires:
     - the app saves the conversation,
     - marks that account "Out of usage · resets <time>" or "Needs login",
     - shows a notification banner + Windows notification with the reset time,
     - silently switches to the next available account,
     - opens a fresh chat there and sends the conversation history plus your
       pending message as a handoff, so Claude picks up where it left off.
   The answer simply appears in the same chat window.
   If every account is out of usage, your message waits and goes out by itself
   as soon as a limit resets.

THE WINDOW
----------
Left sidebar
  - Claude logo +     The two small icons beside the wordmark open the account
    account popover   picker (people icon) and Settings (gear). You can also
                      click the account button at the bottom of the sidebar or
                      the status pill in the top bar.
  - + New chat        Starts a fresh conversation. Every older chat is kept
                      under "Chats and tasks" - nothing is ever deleted.
  - Search            Opens a search box that filters previous chats as you
                      type (Esc or the X clears it).
  - Accounts          Shows how many accounts you have; click to open the
                      account picker popover. Each row shows the account name,
                      Ready / Limited / Needs login / Signing in badge, and
                      hover actions (edit pencil, remove trash). "Sign in"
                      re-opens the sign-in window; "Reset limit" clears the
                      limited flag; "+ Add account" sits at the bottom.
  - Auto-switch       On = move to the next account automatically by itself.
                      Off = keep the current account until you send something.
  - Connectors        Opens Connectors & plugins: add remote MCP servers as
                      connectors, and save /commands as prompt plugins. The
                      badge shows how many are enabled. Also reachable from
                      Settings > App & data > Manage.
  - Activity          Everything the app has been doing (also the clock icon
                      in the top bar).
  - Localhost         Opens the custom localhost web page in your normal
                      browser (http://127.0.0.1:8787/local). It shows the live
                      server status, accounts, current chat preview, previous
                      chats (click one to open it in the chat UI) and activity,
                      with an "Open chat UI" button to use the full chat in the
                      browser as well.
  - Chats and tasks   Your previous chats, newest first. Click one to reopen
                      it (the current chat is saved back into the list). The
                      little sort icon flips oldest/newest first; the chevron
                      collapses the section; "View all" shows the whole list.
  - Bottom account    Current account avatar + name. Click it for the account
    button            picker popover.

Top bar
  - Chat title (blank on a new chat).
  - Account & status pill in the centre ("Main · Ready" / "Switching…").
  - Activity log button on the right.
  - A thin loading bar under the bar while Claude is starting a reply.
  - A notification banner drops down under the bar when a reply is done, when
    an account runs out of usage (with the reset time), when all accounts are
    out of usage, and when the app switches accounts with the handoff. The
    same events also trigger a Windows notification and a soft chime; each one
    stays in the Activity log too.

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
    by pasting an image or by dropping the file onto the window. Attachments
    show inline (images click to enlarge, with a Save pill on the corner and
    an automatic file card if a preview cannot load). Replies format fenced
    code into copyable code panels and links into real links. Replies with
    code blocks or downloadable file links get quick Download chips, and every
    reply has a "Download reply" button. Everything is saved into your
    download folder.
  - Every control is custom-drawn - there are no stock browser widgets:
    Model and Effort use custom animated dropdowns with full keyboard
    navigation; sliders fill with an accent gradient; switches, segmented
    buttons, colour swatches, number steppers, confirm dialogs, floating
    tooltips (no browser title popups), button ripples, custom scrollbars,
    and custom video/audio transport bars (play, scrub, time, mute - never
    the stock media controls) are all part of the app's own look.
  - Video and audio attachments play in a custom player with its own play /
    pause button, draggable scrub rail, time readout and mute control.
  - Account switches play a full-screen switch portal (orbiting rings, warp
    streaks, names from -> to and a live stage) and finish with a "Switched"
    beat. Chat switches, account pills, new messages, notices, toasts,
    download chips and dialogs all animate; reduced-motion settings keep the
    interface calm and still fully usable. Settings > Animations offers
    Full / Subtle / Off, and ambient loops pause while the window is hidden.
  - Account dialogues keep keyboard focus inside the open box (Tab / Shift+Tab
    cycle through its controls, Esc closes only the topmost popup).
  - The gear shows a dot when a newer release is on GitHub. Settings > App &
    data shows the new version, a Copy command button for the installer, and a
    Check now button.
  - Gear icon opens Settings:
      * Background: Clean white (default), Glass (tinted glass panels over
        your real desktop wallpaper with the wallpaper kept completely sharp),
        Claude warm charcoal + terracotta,
        Warm paper, Blue slate, Moss, Dusty rose, 9 dark room scenes, any
        custom colour, or your own image (PNG/JPG/WebP/GIF/BMP/AVIF, 12 MB).
        Custom colours open a built-in colour studio with a saturation/
        brightness pad, hue slider, hex field and palette. Every picked colour
        is kept as picked - black stays black, greys stay neutral, reds stay
        red (nothing drifts to orange) - and picking a background makes the
        accent follow its hue automatically until you choose another accent.
      * Dim and Blur sliders for the background.
      * Accent, sidebar & logo colour: Auto (picked from the background or
        custom colour, neutral for greys/black/white), swatches, or your own
        accent from the colour studio.
      * Animations: Full (everything), Subtle (transitions only, no ambient
        loops) or Off (no motion, ripples or switch portal).
      * Sound: when Claude finishes (Chime + say "Done", Chime only, Silent)
        and a toggle for soft interface sounds.
      * Desktop notifications: Windows notification + chime when Claude
        finishes, an account runs out of usage, or the app switches accounts
        with the handoff.
      * Switching & handoff: "Continue in a new chat after switching" opens a
        fresh chat on the next account and carries the conversation over by
        itself when an account runs out; "Save a handoff copy" writes a .md
        file with the transcript and prompt into your download folder.
      * Downloads: choose the folder that downloads are saved to (empty uses
        your Downloads folder), with an Open folder button.
      * Handoff & limits: history length, fallback cooldown, check interval,
        what to do on expired login, and the handoff message templates.
      * App & data: update check (Check now, automatic check toggle), Open
        data folder, and Export / Import settings (a JSON file saved in your
        download folder).
  - Editing an account also has "Clear browser data": it wipes that account's
    saved Chrome profile (cookies, session, cache) and asks you to sign in
    again, without removing the account from the list.

CONNECTORS & PLUGINS
--------------------
The Connectors button in the sidebar opens a dialog with two tabs.

Connectors
  - + Add connector takes a remote MCP server URL (https://...; http:// works
    for local test servers), an optional name, a transport and authentication.
  - Transport: Auto (tries Streamable HTTP, falls back to legacy SSE),
    Streamable HTTP, or SSE (legacy).
  - Authentication: None, Bearer token, or one custom header (default
    X-API-Key). The token is stored on this PC in connectors.json and is never
    shown again after saving; leave the field blank when editing to keep it.
  - Saving checks the server right away and lists its tools. Each card shows
    a status badge (Connected / Error / Not checked / Paused), the server
    name and version, tool count, auth mode, last check time and any error.
    Refresh re-lists the tools, the switch pauses or resumes the connector,
    Edit changes name/URL/transport/auth (changing the URL, transport or auth
    clears the cached tools), Delete removes it with its token.
  - Enabled connectors are handed to Claude through the chat: before a
    message is sent, the prompt ends with a list of the connector tools
    (name, connector, description, JSON schema) and how to ask for one with a
    ```cas-tool``` JSON block. Claude Switcher runs the tool against the MCP
    server and sends the result back as the next message, up to 3 tool
    rounds per reply. Tool blocks are hidden from the visible chat; errors,
    unknown tools and bad blocks are sent back to Claude so it can explain or
    retry. Only tools/list and tools/call are used.

Plugins
  - + Add plugin saves a /command (letters, numbers, dash, underscore; up to
    32 characters), optional name and description, and a prompt.
  - Put {{args}} where the text typed after the command should go; without
    it, that text is appended at the end. The bubble shows the /command you
    typed; Claude receives the expanded prompt. Handoffs use the expanded form.
  - Type / in the message box to open the plugin picker: Up/Down to choose,
    Tab or Enter to complete, Esc to close. A plugin can also be started from
    its card with "Use in chat". Disable a plugin with its switch; /command
    text then goes through as a normal message.

TERMINAL MODE (cas)
-------------------
Prefer the keyboard? The installer adds this app's folder to your user PATH, so
open a NEW PowerShell, Windows Terminal or cmd window and type:

    cas

The full chat runs right in the terminal: sidebar with your chats and accounts,
markdown replies with streaming, notice banners, a composer with history and a
command palette. If the app is not already running, cas starts it headlessly
(no window) so the terminal is the whole app.

Keys
  Enter              send (Shift+Enter makes a new line)
  Up / Down          message history
  Ctrl+P             command palette (fuzzy search every command)
  Ctrl+O             reopen a past conversation
  Ctrl+N             new chat
  Tab                move focus into the sidebar; arrows pick chats/accounts,
                     Enter opens, Esc returns to the composer
  PgUp / PgDn        scroll the conversation
  Esc                stop the reply in progress / close a popup
  Ctrl+C twice       leave the terminal

Commands
  /new               start a fresh chat
  /chats, /open <n>  list past chats and reopen one
  /accounts          list accounts with status
  /add <label>       add an account and open its sign-in window
  /use <name>        switch the active account
  /login <name>      open the sign-in window for an account
  /reset <name>      clear an account's usage-limit flag
  /auto on|off       toggle automatic switching
  /stop              stop the current reply
  /app               open the normal desktop window
  /help              all commands and shortcuts

More ways to run it
  cas --plain        line mode: read commands and messages from stdin and
                     print replies as plain text (for pipes and scripts)
  cas --demo         try the interface offline with sample data
  cas --port <n>     talk to a local app on another port
  cas --help         every option

REQUIREMENTS
------------
- Windows 10 or 11, 64-bit. Nothing else to install - the runtime is baked in.
- Google Chrome (recommended) or Microsoft Edge.
- Internet connection.

GOOD TO KNOW
------------
- The exe is not code-signed by default, so Windows SmartScreen may say
  "Windows protected your PC". Click "More info" -> "Run anyway". (The build
  supports optional signing; see README.md.)
- All data stays on this PC in %LOCALAPPDATA%\ClaudeSwitcher
  (accounts.json, switcher-config.json, conversation.json, chat-history.json,
  connectors.json, uploads\, themes\, artifacts\, profiles\, app-shell\).
  Delete that folder to reset everything. No passwords are stored - only the
  browser sessions inside each profile.
- The app talks to its own window over 127.0.0.1:8787 (localhost only); nothing
  is exposed to the network. The Localhost button opens the custom localhost
  page at http://127.0.0.1:8787/local in your browser.
- The live connection heals itself: if Windows sleeps or the link blips, the
  app reconnects and re-syncs without "Failed to fetch" pop-ups. If Claude's
  background page drops mid-answer, it reopens a fresh chat and resends the
  handoff automatically once.
- One-command install/update: run
  irm https://raw.githubusercontent.com/ayanalam21/claude-auto-switcher/main/install.ps1 | iex
  It plays an animated terminal showcase while it works: a spinning shaded 3D
  cube in a retro starfield with comets, data rain, a synthwave sun and floor
  grid, live speed/ETA readout, throughput sparkline and a comet-headed
  progress bar that bursts fireworks at milestones. Between stages a
  hyperspace warp flies the cube through tunnel rings and light streaks under
  giant block lettering (DOWNLOAD, INSTALL, READY). When the download
  finishes, fireworks, falling confetti and a big block-letter DONE
  celebration play, then an animated install checklist, then a READY finale.
  Prefer no animation? Add -NoAnim (or set NO_COLOR) for plain progress lines
  with MB done, percent and ETA; redirected output falls back automatically.
  Interrupted downloads retry and resume where they left off, the running app
  stays open until the new build is downloaded and unpacked, and the download
  is checked against the release's SHA-256 checksum when one is published.
  It installs to %LOCALAPPDATA%\ClaudeSwitcher\app (with cas.exe and that folder
  added to your PATH for the terminal mode), opens the app, and leaves a
  ready-to-open Claude Switcher.exe in your Downloads folder so you can
  double-click it again any time from File Explorer.
- The app reuses accounts and profiles from the old Claude Switcher if present.
  On upgrade, anyone still on an old preset look (the old dark Claude room,
  Dead mall, Pool, Overcast...) starts once on the Clean white default with a
  neutral accent, so nothing stays stuck on the old sunset orange. Custom
  background colours, your own images and accents you picked yourself are
  kept, and every scene is still in Settings if you want it back.
- Usage limits are read from the claude.ai page text. If a limit banner is
  worded unusually and is not detected, the raw text shows up in the Activity
  log.
- If a background page has trouble (e.g. a browser challenge), the app falls
  back to a normal Chrome window for that account as a backend.
- Warning: rotating accounts to get around usage limits may be treated as abuse
  under Anthropic's terms and can get accounts banned. Use at your own risk.
