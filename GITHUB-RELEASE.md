# Put Claude Auto Switcher on GitHub (so friends can install it with one command)

Everything is already prepared in this folder:

- `.github/workflows/release.yml` — every time you push a version tag (`v2.0.0`, `v2.0.1`, ...)
  GitHub first runs the test gate (`installer-check`, `feature-check`, `mock-test`, `switch-check`),
  then builds the full exe and the lite exe on a Windows machine, writes a `.sha256` checksum for
  each zip, signs the exes when signing is configured, and attaches everything to a GitHub Release.
- `install.ps1` — the installer your friends run in PowerShell. It fetches the **latest**
  release, downloads the right zip (retrying and resuming if the connection drops), verifies the
  published `.sha256` checksum when present, installs to `%LOCALAPPDATA%\ClaudeSwitcher\app`,
  closes the old copy only after the new one is on disk, and opens the app.
- `.gitignore` — keeps `node_modules\`, `dist\` and build junk out of the repo.

## One-time setup

1. **Install Git for Windows** (if you don't have it):
   open PowerShell and run
   `winget install --id Git.Git -e --source winget`
   then close and reopen PowerShell.

2. **Silence git line-ending noise and make the repo:**
   ```powershell
   cd "C:\Users\mr_crabs\Documents\Default Project\claude-switcher"
   git init -b main
   git add .
   git commit -m "Claude Auto Switcher 2.0"
   ```

3. **Create a PUBLIC repo on GitHub** named `claude-auto-switcher`
   (github.com -> + -> New repository -> name `claude-auto-switcher` -> Public -> Create,
   do NOT tick "Add a README").
   Then connect and push:
   ```powershell
   git remote add origin https://github.com/ayanalam21/claude-auto-switcher.git
   git push -u origin main
   ```
   (If it asks you to sign in, sign in with your GitHub account. A browser window / device code
   appears the first time.)

4. **Point `install.ps1` at your repo** — open `install.ps1` and replace
   `ayanalam21` with your GitHub username (two places: the comment at the top is
   optional, the `$Owner = ...` line is the one that matters). Commit and push that edit:
   ```powershell
   git add install.ps1
   git commit -m "Set GitHub repo in installer"
   git push
   ```

5. **Publish the first release** — push a version tag:
   ```powershell
   git tag v2.0.0
   git push origin v2.0.0
   ```
   Open your repo on GitHub -> **Actions** tab. "Build and Release" runs for ~2–3 minutes and
   builds both exes. When it turns green, the **Releases** page has both zips attached.

   *Shortcut without Actions:* on GitHub -> Releases -> "Draft a new release" -> tag `v2.0.13`
   -> attach the `Claude-Auto-Switcher-2.0.13-win-x64.zip` (and lite zip) written by
   `node build\build.js` / `node build\build-lite.js` (in your Downloads folder or `DOWNLOADS_DIR`) ->
   "Publish release". The installer finds the newest release either way. (Without the `.sha256`
   files attached, the installer simply skips the checksum step.)

## What friends run

Send them this single PowerShell command:

```powershell
irm https://raw.githubusercontent.com/ayanalam21/claude-auto-switcher/main/install.ps1 | iex
```

- Full version (recommended): the command above.
- Tiny lite version (downloads the Node runtime on first run):
  ```powershell
  & ([scriptblock]::Create((irm https://raw.githubusercontent.com/ayanalam21/claude-auto-switcher/main/install.ps1))) -Lite
  ```
- Update to the newest release later: run the same command again. It closes the old app,
  replaces the exe and reopens it. Their chats/accounts/settings in
  `%LOCALAPPDATA%\ClaudeSwitcher` are kept.

## Releasing a new version

After changing the code, commit + push as usual, then:

```powershell
git tag v2.0.1
git push origin v2.0.1
```

Wait for Actions to finish — everyone's install command now gets `v2.0.1` automatically.

## Optional: code signing

Signing removes most SmartScreen / antivirus warnings. The build scripts and release workflow
support two hooks; without either one, builds print `Code signing skipped` and work as before.

- **Certificate file (signtool):** add repository secrets `CAS_SIGN_PFX_BASE64` (the `.pfx` file
  base64-encoded) and `CAS_SIGN_PFX_PASSWORD`. The workflow decodes the `.pfx` to a temporary file,
  signs both exes with the Windows SDK `signtool.exe`, and deletes the file afterwards. Locally,
  set `CAS_SIGN_PFX` to the `.pfx` path and `CAS_SIGN_PFX_PASSWORD`; optional `CAS_SIGN_TIMESTAMP`
  (default `http://timestamp.digicert.com`) and `CAS_SIGNTOOL`.
- **Custom command (Azure Trusted Signing or any provider):** add a repository variable
  `CAS_SIGN_CMD`, e.g.
  `trusted-signing-cli -e https://weu.codesigning.azure.net -a <account> -c <profile> -d ClaudeAutoSwitcher {exe}`
  (plus whatever credentials that tool needs in the workflow environment). Optional variable
  `CAS_SIGN_TIMESTAMP`. `{exe}` is replaced with the quoted path of the built exe.

## Notes

- The repo must be **public** for friends to download without a GitHub login.
- The exe is unsigned unless you configure signing above, so Windows SmartScreen may say
  "Windows protected your PC" on other PCs: More info -> Run anyway.
- The repo owner is `ayanalam21` (`$Owner` in `install.ps1`).
