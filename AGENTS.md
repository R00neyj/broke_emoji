# AGENTS.md

> Korean version: [AGENTS.ko.md](AGENTS.ko.md). Keep both files in sync; this English file is the source of truth for rules.

## Project

`make_emoji` turns user images into KakaoTalk-ready "emoticon-style" images and shows them in a gallery where each item can be copied to the clipboard in one action, then pasted straight into a KakaoTalk chat.

Core flow:

1. User adds an image (drag-and-drop / paste). The top-bar + button opens the current tab's folder in Explorer; PNGs put there show up through the folder poll as-is (no processing).
2. App processes it: removes a flat background (e.g. the chat background captured in a screenshot) per the `removeBg` setting — `ask` (default; only when removal finds a flat background, a chooser previews both versions on the chat background: Enter removes unless focus is on another choice button, Esc skips the image, "남은 N개도 똑같이" applies the choice to the rest of a multi-image paste/drop, so skip + it drops the rest; images go to the tab shown at paste/drop time), `always`, or `never` — and stores a PNG. Contain/cover modes trim after background removal and cap the longest side at 1024 px (halved step by step, so an original-size copy stays sharp); original mode preserves the input canvas dimensions and margins, including when the background is removed.
3. Result appears in a gallery styled after KakaoTalk's emoticon window, previewed on the user's chat background color.
4. One click composites the image onto the user's chat background color at the output canvas size and copies it to the clipboard. When this shrinks the image, it is halved step by step before the final resize, then sharpened (unsharp mask) to keep thin lines crisp; the amount is a settings slider (`sharpen`, 0–100% in steps of 5, default 35%, 0 = off).

## Background Color (core requirement)

- A transparent PNG is useless: KakaoTalk fills transparency with white/black. The copied image MUST be opaque and painted with the user's own chat background color so it blends in like a real emoticon.
- Each user's chat background differs, so the color is a user setting (color picker, hex, on-screen eyedropper; default KakaoTalk `#BACEE0`).
- Background removal only runs when at least 40% of the border is one flat color; photos and scenes are kept as-is. Enclosed pockets are removed only for tinted backgrounds (not white/gray) so eyes and teeth survive. On white/gray, a subject cut off by the frame (white body running off an edge with no outline) keeps its inside: with gaps narrower than about 8% of the long side closed (closing radius 4%), an edge-connected area touching only one side and covering ≥10% of the image counts as subject, not background (tradeoff: a large white gap between legs reaching one edge also stays; erase it with 투명 처리).

## Principles

- **Lightweight first.** Prefer the lightest language/runtime that does the job. Minimize dependencies, install steps, and binary/bundle size. Every new dependency needs a reason.
- **Boring and small.** No frameworks or abstractions unless they remove more code than they add.
- **Local only.** Images never leave the user's machine. No telemetry. The only network calls are the update check (a GitHub latest-release query from the settings window's button, or at start when `updateCheck` is on, default off) and, only after the user confirms in the settings window, the download of that release's asset from this project's GitHub releases. Nothing is sent besides those requests; nothing is downloaded or installed without that confirmation.

## Image Size Rules

- KakaoTalk's official emoticon spec is **360×360 px**. Treat this as the reference size.
- Our output is pasted into chat as a **regular image**, not an official emoticon. KakaoTalk renders regular images differently, so the output must be sized/padded so that it **appears at the same visual size and ratio as a real emoticon** in the chat.
- Never stretch: preserve the source aspect ratio, fit inside the target canvas, fill the rest with padding.
- The exact output dimensions and padding must be **calibrated by testing in actual KakaoTalk** (PC and mobile) and recorded here once confirmed. The background is decided (see above).

| Item | Value | Status |
| --- | --- | --- |
| Reference size | 360×360 | KakaoTalk spec |
| Output canvas | Square, default 120×120, padding 0% (user setting) | Needs calibration |
| Image fit | Contain (default, whole image + background padding), cover (center-cropped square), or original (preserves input dimensions/margins on import, no auto-trimming or 1024px storage cap; copies at stored size, scaled down only when the longest side exceeds 1024 px; output size and padding ignored); global setting | Decided |
| Background | Opaque, user's chat background color (default `#BACEE0`) | Decided |
| Format | Stored: transparent PNG. Clipboard: opaque bitmap | Decided |

## GUI / Tech Stack

- **Tauri 2** (Rust backend + web UI). Decided with the project owner.
- **Frontend:** plain HTML/CSS/JS (vanilla). No UI framework or bundler unless the owner approves. Image processing runs here on `<canvas>` (`src/imaging.js` holds DOM-free pixel logic). `src/common.js` (settings defaults/validation, save + sync, shared helpers, theme) is loaded by both pages; `index.html` + `src/main.js` is the gallery, `settings.html` + `src/settings.js` the settings window.
- **Backend (Rust):** gallery file I/O (off the UI thread; writes are atomic: temp file, then rename), clipboard, native drag, docking beside KakaoTalk, tray, single instance, autostart registry entry, screen eyedropper, update download/install. Windows only (non-Windows builds fail with `compile_error!`). Crates: `tauri`, `serde`, `arboard` (clipboard image write), `drag` (OS file drag-out). Keep crates minimal and justify each one.
- **Clipboard:** copy processed images as image data (not file paths) so they paste directly into KakaoTalk.
- **Window:** small, resizable; default and minimum 340×320 (fits 4 columns). Gallery cells are fixed at 70px with 10px gaps, matching KakaoTalk's emoticon window; wider windows add columns. Cells and tab icons show in-memory thumbnails (short side = 70 px × device pixel ratio, at most 4 decoded at once); full images are read only for copy, drag, hover preview, crop and erase (the 24 most recent stay cached).
- **Dock beside KakaoTalk:** a top-bar button (setting `dock`) docks the gallery beside the active KakaoTalk PC chat room: when a chat room becomes the foreground window, the gallery moves next to it and takes the chat room's height (top and bottom aligned; width is kept; if the window's minimum height is taller it stays bottom-aligned), and is raised right above it without taking focus, and it follows while the chat room moves or resizes (height included). When the followed chat room is minimized, the gallery is minimized too (without activation) and comes back when a chat room is restored or activated; a gallery the user minimized stays minimized. Side is a setting (`dockSide`, default right); it flips to the other side when it would leave the monitor. Out-of-context WinEvent hooks via `windows-sys` (no injection, no new crate). A chat room = visible, minimizable, non-topmost, non-tool top-level window of `KakaoTalk.exe` containing a `RICHEDIT50W`; the main window (friend list) and notification popups are ignored. Windows only.
- **Chat room closed:** when the followed chat room is closed (window destroyed or hidden) and no other chat room is open, the gallery hides and a tray icon (menu: 열기 / 종료, left-click opens) is always shown and keeps the app running; the gallery reappears when a chat room opens again (rescanned on a timer because a new chat room's input is created after it becomes foreground). `tauri` feature `tray-icon` is the only addition.
- **Autostart:** setting `autostart` (default off) writes `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` (value `거지티콘` = `"<exe>" --autostart`, rewritten on each start while on so a moved exe keeps working; `windows-sys` registry feature, no new crate). Started with `--autostart` the gallery window is hidden until a chat room opens (shown right away when docking is off, since then no chat room event would bring it back). This is the one thing the app itself writes outside the data folder, and only when the user turns it on (the installer separately writes its own entries, see Portable).
- **Single instance:** a named mutex allows one running copy; a second launch finds the running window by its window class, shows it (also from the tray) and exits. Debug builds use their own mutex and class (`.dev`) so `npm run dev` runs next to an installed copy.
- **Theme:** setting with System (default, follows the OS light/dark mode live), Light, Dark. Applied as `data-theme` on `<html>` plus the native title bar. Colors live as CSS variables in `:root`; never hardcode UI colors.
- **Drag out:** dragging a cell out of the window starts a native file drag (crate `drag`) of the composited PNG written to `<data>/drag/`, so it can be dropped into a KakaoTalk chat. That folder is cleared on app start, not per drag, because the drop target may read the file later.
- **Multi-select:** long-press a cell (or right-click → 여러 개 선택) to enter selection mode; clicks toggle, the bottom bar offers select all / move to tab / delete / done, Esc exits.
- **Tab bar:** shows 1–3 rows of packs (setting `packRows`, default 2) and scrolls beyond; a handle on its bottom border resizes it while dragging and snaps to whole rows on release, like KakaoTalk.
- **최근 사용 · 즐겨찾기:** the first pack (star + clock icon) shows two lists instead of a tab, switched by 최근 사용 / 즐겨찾기 under the tab bar. 최근 사용: images copied (any copy) or dragged out, newest first, at most 40. 즐겨찾기: right-click → 즐겨찾기 추가/해제, newest first. In these lists multi-select and delete are off; 최근 사용 also offers 최근 사용에서 빼기. Pasting or dropping there adds to the last open tab.
- **Copy at original size:** right-click → 원본 크기로 복사, or Ctrl+click on a cell, copies that one image at its stored size (no output canvas or padding; still painted on the chat background; longest side capped at 1024 px, the stored file is untouched), regardless of the global fit/size setting. Plain 복사 / click / drag-out keep following the global setting.
- **Hover preview:** resting the mouse on a cell for 350 ms shows an enlarged copy (up to 220 px, on the chat background) above or below it, whichever has more room; it ignores the pointer and hides on leave, press, right-click, or scroll.
- **Crop:** right-click → 자르기 opens a crop view (drag to move; any edge or corner resizes with the opposite side fixed; square lock on by default, where an edge drag keeps the box centered on the other axis and shifts it to stay inside). The box may extend past the image up to a square of the image's long side; that area stays transparent and gets the chat background on copy. "새로 저장" adds the crop as a new image; "덮어쓰기" replaces the stored PNG (irreversible).
- **Magic-wand erase:** right-click → 투명 처리 opens an erase view previewed on the chat background. Clicking makes the connected area of similar color (within the background tolerance setting) transparent, with the same rim un-blending as automatic removal; covers pockets the automatic pass keeps (e.g. inside "ㅇ" on white). 되돌리기 undoes clicks (last 20); "새로 저장" / "덮어쓰기" as in crop.
- **Settings window:** the gear opens a separate window (`settings.html`, owned by the gallery window). Both windows write `settings.json` (atomically) and sync via the `settings-changed` event; on load, unknown keys are dropped and invalid values fall back to defaults ; a `schema` number lets a release reset a saved value once (schema 1: `removeBg` back to `ask` for everyone, saved right away so the user's later choice sticks); the gallery window applies side effects (dock, autostart, gallery folder); closing the gallery quits the app. Background presets are KakaoTalk's 15 built-in chat colors. **Update:** the "업데이트 확인" button fetches `https://api.github.com/repos/R00neyj/broke_emoji/releases/latest` from the webview and compares `tag_name` with the app version; when newer, the button becomes "지금 업데이트" and the next click runs `install_update(tag)`: Rust downloads the release asset with `curl.exe` (HTTPS only, redirects included; leftover `%TEMP%\broke_emoji-*-setup.exe` files are deleted at start; no extra crate; only `tag`, validated as `vX.Y.Z`, is caller-supplied, so the URL is always `github.com/R00neyj/broke_emoji/releases/download/<tag>/…`; the result must be a PE file over 1 MB), then exits and the new version starts. Installed copy (`uninstall.exe` beside the exe): runs `broke_emoji-<tag>-setup.exe /P /UPDATE /R` (progress only, no prompts, relaunch). Portable exe: downloads `broke_emoji-<tag>.exe` next to itself, renames the running exe to `.old`, swaps the new one in and starts it with `--updated` (the new process retries the single-instance mutex for 5 s; `.old` is deleted on start). Debug builds refuse. The `updateCheck` checkbox (default off) does the check silently at start and only shows a toast when a newer version exists; it never installs by itself. No signature check beyond HTTPS to GitHub.

## Build

- Prerequisites (Windows): Rust (MSVC toolchain), Visual Studio Build Tools with the C++ workload, Node.js (only for the Tauri CLI).
- `npm install`, then `npm run dev` to run, `npm run build` to produce the portable `src-tauri/target/release/거지티콘.exe` (`--no-bundle`), `npm run build:installer` to produce the NSIS installer in `src-tauri/target/release/bundle/nsis/`. The installer is per-user (`installMode: currentUser`, no admin rights), installs to `%LOCALAPPDATA%\거지티콘`, and adds a Start menu entry so the app shows up in Windows search; the release workflow uploads both `broke_emoji-<tag>.exe` and `broke_emoji-<tag>-setup.exe`.

## Storage

- The gallery is **persistent and folder-based**: one gallery folder on disk is the source of truth.
- Processed images are saved as PNG files in that folder; the gallery lists the folder's contents on startup and picks up outside changes (files/folders added, replaced, or removed in Explorer) automatically by polling a folder fingerprint every 1.5 s while the window is not minimized. No watcher crate; no manual refresh button.
- No database or index of the gallery; the folder itself is the state. The one exception is `lists.json` in the data folder: 최근 사용 / 즐겨찾기 as `"tab/name"` keys relative to the gallery folder. Entries whose file is missing are hidden, not dropped (switching the gallery folder back restores them); files the app itself moves, renames or deletes are rekeyed.
- **Portable:** everything lives in `거지티콘_data/` next to the exe: `settings.json`, `lists.json`, the default gallery `gallery/`, and the WebView2 profile `webview/`. The portable exe writes nothing to AppData. Moving the exe together with that folder moves the whole app. The installed copy works the same way: the data folder sits in `%LOCALAPPDATA%\거지티콘` (writable, no admin needed). The installer additionally writes a Start menu shortcut and the HKCU Uninstall key. Uninstalling runs a non-recursive `RMDir`, so `거지티콘_data/` (and the install folder holding it) survives; the uninstaller's "delete app data" option only removes `%LOCALAPPDATA%\com.yoonjinwon.makeemoji`, not the gallery.
- Gallery folder location: default `gallery` (relative paths resolve against the data folder), changeable in settings; it may not be, contain, or sit inside the data folder's `drag`/`webview` folders. Each subfolder is a tab (add / rename / delete-if-empty from the tab bar; names may not end in `.` or a space); PNGs in the root form the default tab, which cannot be renamed.

## Documentation Rules

- Rules are written in English in `AGENTS.md`; the Korean mirror is `AGENTS.ko.md`. Any change to one MUST be applied to the other in the same change.
- `CLAUDE.md` only references `AGENTS.md`. Do not add content to it.
- User-facing communication with the project owner is in Korean.
