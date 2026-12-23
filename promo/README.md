# Claude Switcher — 45s TikTok promo

Vertical 1080×1920 / 30 fps / 45.0 s promo built from real app captures, with a 128 BPM
soundtrack and VO. Everything is deterministic: the animation is a pure function of `t`
(`window.__seek(t)`), so frames render identically on every run.

## Files

| File | What it is |
|---|---|
| `claude-switcher-tiktok-45s.mp4` | Final video — H.264 High / yuv420p, 1080×1920, 30 fps CFR, AAC 192 kbps 48 kHz stereo, faststart. |
| `cover.png` | 1080×1920 end-card cover frame. |
| `cover-hook.png` | 1080×1920 hook cover frame (usage limit card). |
| `promo.html` | Self-contained animation page (built from `src/`). Open over http, not `file://`. |
| `src/` | `style.css`, `body.html`, `app-core.js`, `app-scenes-a.js`, `app-scenes-b.js`, `app-paint.js`. |
| `build.js` | Concatenates `src/*` into `promo.html`. |
| `vo.js` → `mix.js` → `music.js` | VO generation (edge-tts), VO placement + loudness mastering, music synthesis. Output: `audio/final-mix.wav`. |
| `shots.js` | Captures the real app screenshots in `assets/` from a temp data dir on port 8843 (does not touch the installed app or user data). |
| `render.js` | Headless Chrome + CDP frame capture piped into ffmpeg. Also renders preview stills. |
| `assets/` | Real app captures: chat, popover, artifact dock, themes, switch veils, plus `rects.json` layout coordinates. |

## Rebuild

```powershell
# 1. soundtrack (optional — final-mix.wav is committed)
node promo/vo.js
node promo/music.js
node promo/mix.js

# 2. page
node promo/build.js

# 3. preview stills or the full video
node promo/render.js stills 2.6,9.9,15.7,23.7,34.2,40.6,43.4 --scale=0.5
node promo/render.js video --out=promo/claude-switcher-tiktok-45s.mp4 --crf=17 --preset=medium
```

`render.js` expects ffmpeg at the Lunar Client path and Chrome at the default Windows path
(constants at the top of the file).

## Timeline

128 BPM → beat 0.46875 s, bar 1.875 s, 24 bars = 45.0 s.

| Time (s) | Section | On screen |
|---|---|---|
| 0.00 – 3.75 | Hook | Tile stamp, "CLAUDE HIT THE LIMIT.", usage-limit card, typed "IT KEPT TYPING." |
| 3.75 – 7.50 | Reveal | Tile + wordmark + chips (Free / Open source / Windows), chat window rises |
| 7.50 – 13.12 | Auto-switch | Account picker over chat → real "Switching account" portal → "SWITCHED / Ready" |
| 13.12 – 16.87 | Handoff | Push-in on the "Switched to Backup" notice — conversation carries over |
| 16.87 – 24.37 | Artifacts | Artifact card drops in, click Open → live docked preview → dock pops out → Save to Downloads |
| 24.37 – 30.00 | Themes | Midnight hallway, Dusty rose, Claude, Warm paper → Glass over wallpaper |
| 30.00 – 35.62 | Terminal | Windows Terminal mock: `cas`, accounts list, `refactor the upload route`, reply |
| 35.62 – 41.25 | Speed round | Four cards stack on the beat: MCP connectors, Plugins, Auto-continue, One-line install |
| 41.25 – 45.00 | End card | Tile, "Claude Switcher / Switch accounts. Stay coding.", URL, "Download free · Link in bio" |

Audio: −14.0 LUFS integrated, LRA 3.9 LU, peak −1.0 dBFS, music ducked under 10 VO lines
(voice `en-US-AndrewMultilingualNeural`).

## TikTok post

**Caption:** Tired of hitting Claude rate limits mid-build? Auto-switch accounts and keep coding. Free + open source. Link in bio.

**Hashtags:** `#ai #coding #windows #opensource #claude #claudecode #buildinpublic #devtools`

**Cover text:** Rate limited? Auto-switch.
