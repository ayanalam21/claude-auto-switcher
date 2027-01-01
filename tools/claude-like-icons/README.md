# Claude Like Icons

Swaps the thumbs up / thumbs down feedback icons in Claude desktop for the Solar icons in `icons/`:

- `like-linear.png` / `dislike-linear.png` — idle outline icons
- `like-bold.png` / `dislike-bold.png` — pressed/filled icons

## Run

```powershell
node tools/claude-like-icons/patch.js
```

Creates a user-writable copy at `%LOCALAPPDATA%\ClaudeLikeIcons\app`, patches it, and writes the launcher:

```
%LOCALAPPDATA%\ClaudeLikeIcons\Claude Like Icons.cmd
```

Launch Claude from that `.cmd` to get the swapped icons. The installed WindowsApps copy is not modified.

## How it works

- The chat view is the `claude.ai` page inside the app's webview; `ion-dist.asar` is only the shell underneath.
- `patch.js` appends a hook to `.vite/build/launcher.js` in the copied `resources/app.asar`. On every `claude.ai` webview `dom-ready` it runs a small script that adds a `<style>` block and a `MutationObserver`.
- The script tags Anthropicons `span[data-cds="Icon"]` glyphs at codepoints `E0FB` (ThumbsUp), `E0FC` (ThumbsUpFilled), `E0F9` (ThumbsDown), `E0FA` (ThumbsDownFilled) with `data-cds-like="up|down"` and `data-cds-like-on` for filled. CSS hides the glyph with `-webkit-text-fill-color: transparent` and paints the PNG through `mask-image` using `background-color: currentColor`, so the icon follows the theme colour (light/dark/dimmed).
- Asar header SHA-256 is recomputed and the `resources\app.asar` slot in the copied `claude.exe` is updated to match (Electron's embedded asar integrity table).
- `--refresh` re-patches the existing copy without re-copying the app.

## After a Claude update

Run `node tools/claude-like-icons/patch.js` again (no `--refresh`) to copy and patch the new installed version.

## Files

- `patch.js` — copy + patch + launcher
- `icons/` — Solar linear/bold like/dislike PNGs (256×256)
