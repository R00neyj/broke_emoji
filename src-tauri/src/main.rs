#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(not(windows))]
compile_error!("거지티콘 runs on Windows only (KakaoTalk PC docking, Win32 clipboard, tray and registry).");

use std::{
    borrow::Cow,
    collections::hash_map::DefaultHasher,
    fs,
    hash::{Hash, Hasher},
    io::Write,
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU32, Ordering},
        Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};

mod dock;

use serde::Serialize;
use tauri::{
    ipc::{InvokeBody, Request, Response},
    Emitter, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

const APP_NAME: &str = "거지티콘";
/// Single-instance mutex name and main window class. Debug builds use their own, so
/// `npm run dev` can run next to an installed copy.
const INSTANCE: &str = if cfg!(debug_assertions) { "com.yoonjinwon.makeemoji.dev" } else { "com.yoonjinwon.makeemoji" };
/// Argument of the Run-key command: start hidden until a KakaoTalk chat room opens.
const AUTOSTART_ARG: &str = "--autostart";
/// Argument of a freshly swapped portable exe: wait for the old process to release the instance mutex.
const UPDATED_ARG: &str = "--updated";
/// Where release assets of this project are published (the update downloads only from here).
const RELEASE_DOWNLOAD: &str = "https://github.com/R00neyj/broke_emoji/releases/download";

/// Portable data folder next to the exe: settings, default gallery, WebView2 profile.
struct DataDir(PathBuf);

/// Gallery root folder. The folder contents are the only state:
/// PNGs in the root form the default tab, each subfolder is another tab.
/// Commands that touch it run on the async runtime (`command(async)`), not the main thread,
/// so a large or slow (network) folder never stalls the UI or the dock's window moves.
struct Gallery(Mutex<PathBuf>);

/// Held while a free file name is picked and taken (save, move): those commands run concurrently.
static NAMING: Mutex<()> = Mutex::new(());

#[derive(Serialize)]
struct Tab {
    name: String,
    files: Vec<String>,
}

/// Image the editor window works on; `mode` is "crop" or "erase".
#[derive(Serialize, Clone)]
struct EditTarget {
    mode: String,
    tab: String,
    name: String,
}

fn err(e: impl ToString) -> String {
    e.to_string()
}

/// NUL-terminated UTF-16 for Win32 calls.
fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Startup failure. Release builds have no console and abort on panic, so a panic would
/// end the app without a word.
fn fail(message: &str) -> ! {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};
    // SAFETY: NUL-terminated UTF-16 buffers outlive the call.
    unsafe { MessageBoxW(std::ptr::null_mut(), wide(message).as_ptr(), wide(APP_NAME).as_ptr(), MB_OK | MB_ICONERROR) };
    std::process::exit(1);
}

/// Accepts a single plain path component only: no separators, nothing Win32 would rewrite
/// (it drops a trailing `.` or space, so `abc.` would land in `abc`; this also rules out `.`/`..`).
fn plain(name: &str) -> Result<&str, String> {
    let bad = name.is_empty()
        || name.ends_with(['.', ' '])
        || name
            .chars()
            .any(|c| matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control());
    if bad {
        Err(format!("잘못된 이름: {name}"))
    } else {
        Ok(name)
    }
}

fn root(state: &State<Gallery>) -> PathBuf {
    state.0.lock().unwrap().clone()
}

/// `""` is the root tab.
fn tab_dir(root: PathBuf, tab: &str) -> Result<PathBuf, String> {
    if tab.is_empty() {
        Ok(root)
    } else {
        Ok(root.join(plain(tab)?))
    }
}

fn png_files(dir: &Path) -> Vec<String> {
    let mut files: Vec<String> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| n.to_ascii_lowercase().ends_with(".png"))
        .collect();
    files.sort();
    files
}

/// First free `<millis>.png` name in `dir`; callers hold `NAMING` until they take it.
fn free_png(dir: &Path) -> Result<String, String> {
    let mut stamp = SystemTime::now().duration_since(UNIX_EPOCH).map_err(err)?.as_millis();
    loop {
        let name = format!("{stamp}.png");
        if !dir.join(&name).exists() {
            return Ok(name);
        }
        stamp += 1;
    }
}

/// Writes to a temp file beside `path`, then renames it over `path`, so a crash or a full disk
/// never leaves a truncated file. The temp name ends in `.tmp`, never `.png`, so the gallery
/// listing and fingerprint skip a leftover one; each call has its own because commands run
/// concurrently.
fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(format!(".{}.tmp", NEXT.fetch_add(1, Ordering::Relaxed)));
    let tmp = PathBuf::from(tmp);
    let written = fs::File::create(&tmp)
        .and_then(|mut f| {
            f.write_all(bytes)?;
            f.sync_all()
        })
        .and_then(|()| fs::rename(&tmp, path));
    if written.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    written.map_err(err)
}

/// Body of a raw-body request (`invoke(cmd, uint8Array, …)`): no per-byte JSON serialization.
fn raw_body<'a>(request: &'a Request<'_>) -> Result<&'a [u8], String> {
    match request.body() {
        InvokeBody::Raw(bytes) => Ok(bytes),
        _ => Err("이미지 데이터가 없어요".into()),
    }
}

/// Header of a raw-body request, percent-decoded as UTF-8 (the page sends `encodeURIComponent`
/// values, since header values are ASCII only). `None` when absent.
fn header(request: &Request<'_>, key: &str) -> Result<Option<String>, String> {
    let Some(value) = request.headers().get(key) else { return Ok(None) };
    let s = value.as_bytes();
    let hex = |i: usize| s.get(i).and_then(|&b| (b as char).to_digit(16));
    let mut out = Vec::with_capacity(s.len());
    let mut i = 0;
    while i < s.len() {
        if s[i] == b'%' {
            let (Some(hi), Some(lo)) = (hex(i + 1), hex(i + 2)) else {
                return Err(format!("잘못된 {key} 값"));
            };
            out.push((hi * 16 + lo) as u8);
            i += 3;
        } else {
            out.push(s[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map(Some).map_err(err)
}

/// Sets the gallery folder, creating it if needed. Empty means `<data>/gallery`;
/// relative paths resolve against the data folder so the app stays portable.
/// Returns the path as it should be shown/saved (relative when inside the data folder).
#[tauri::command(async)]
fn open_gallery(data: State<DataDir>, state: State<Gallery>, dir: Option<String>) -> Result<String, String> {
    let dir = dir
        .map(|d| d.trim().to_owned())
        .filter(|d| !d.is_empty())
        .unwrap_or_else(|| "gallery".into());
    let path = data.0.join(&dir);
    fs::create_dir_all(&path).map_err(err)?;
    // The data folder, a folder holding it, or its `drag`/`webview` folders would show app
    // files as tabs (and `drag` is emptied on every start).
    let (real, data_real) = (fs::canonicalize(&path).map_err(err)?, fs::canonicalize(&data.0).map_err(err)?);
    if data_real.starts_with(&real) || ["drag", "webview"].iter().any(|d| real.starts_with(data_real.join(d))) {
        return Err("앱 데이터 폴더와 겹치는 폴더는 갤러리로 쓸 수 없어요".into());
    }
    let shown = match path.strip_prefix(&data.0) {
        Ok(rel) => rel.to_string_lossy().into_owned(),
        Err(_) => path.to_string_lossy().into_owned(),
    };
    *state.0.lock().unwrap() = path;
    Ok(shown)
}

/// Stays on the main thread: saves from one window then land in the order they were sent.
#[tauri::command]
fn save_settings(data: State<DataDir>, json: String) -> Result<(), String> {
    write_atomic(&data.0.join("settings.json"), json.as_bytes())
}

/// Recently used and favorite images (`"tab/name"` keys relative to the gallery folder),
/// kept in the data folder so the gallery folder holds images only.
#[tauri::command]
fn load_lists(data: State<DataDir>) -> String {
    fs::read_to_string(data.0.join("lists.json")).unwrap_or_default()
}

/// Main thread like `save_settings`, so quick saves land in order.
#[tauri::command]
fn save_lists(data: State<DataDir>, json: String) -> Result<(), String> {
    write_atomic(&data.0.join("lists.json"), json.as_bytes())
}

#[tauri::command(async)]
fn list_tabs(state: State<Gallery>) -> Result<Vec<Tab>, String> {
    let root = root(&state);
    let mut tabs = vec![Tab {
        name: String::new(),
        files: png_files(&root),
    }];
    let mut dirs: Vec<String> = fs::read_dir(&root)
        .map_err(err)?
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter_map(|e| e.file_name().into_string().ok())
        .collect();
    dirs.sort();
    for name in dirs {
        let files = png_files(&root.join(&name));
        tabs.push(Tab { name, files });
    }
    Ok(tabs)
}

/// Fingerprint of the gallery (tab folders plus PNG names, sizes, mtimes). The UI
/// polls it to pick up changes made outside the app, e.g. files copied in via
/// Explorer. A string because a u64 does not fit a JS number.
#[tauri::command(async)]
fn gallery_stamp(state: State<Gallery>) -> String {
    let mut h = DefaultHasher::new();
    hash_dir(&root(&state), &mut h, true);
    format!("{:x}", h.finish())
}

fn hash_dir(dir: &Path, h: &mut DefaultHasher, tabs: bool) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    let mut entries: Vec<_> = entries.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for e in entries {
        let Ok(meta) = e.metadata() else { continue };
        let name = e.file_name();
        if meta.is_dir() {
            if tabs {
                name.hash(h);
                hash_dir(&e.path(), h, false);
            }
        } else if name.to_string_lossy().to_ascii_lowercase().ends_with(".png") {
            name.hash(h);
            meta.len().hash(h);
            meta.modified().ok().hash(h);
        }
    }
}

#[tauri::command(async)]
fn read_image(state: State<Gallery>, tab: String, name: String) -> Result<Response, String> {
    let path = tab_dir(root(&state), &tab)?.join(plain(&name)?);
    Ok(Response::new(fs::read(path).map_err(err)?))
}

/// Saves already-processed PNG bytes (raw body) into the tab folder (`tab` header, absent =
/// root tab); returns the new file name.
#[tauri::command(async)]
fn save_image(state: State<Gallery>, request: Request<'_>) -> Result<String, String> {
    let png = raw_body(&request)?;
    let dir = tab_dir(root(&state), &header(&request, "tab")?.unwrap_or_default())?;
    let _naming = NAMING.lock().unwrap();
    let name = free_png(&dir)?;
    write_atomic(&dir.join(&name), png)?;
    Ok(name)
}

#[tauri::command(async)]
fn delete_image(state: State<Gallery>, tab: String, name: String) -> Result<(), String> {
    fs::remove_file(tab_dir(root(&state), &tab)?.join(plain(&name)?)).map_err(err)
}

/// Overwrites an existing image (crop/erase "덮어쓰기") with the raw body; `tab`/`name` headers.
#[tauri::command(async)]
fn replace_image(state: State<Gallery>, request: Request<'_>) -> Result<(), String> {
    let png = raw_body(&request)?;
    let tab = header(&request, "tab")?.unwrap_or_default();
    let name = header(&request, "name")?.ok_or("이미지 이름이 없어요")?;
    let path = tab_dir(root(&state), &tab)?.join(plain(&name)?);
    if !path.is_file() {
        return Err("원본 이미지가 없어요".into());
    }
    write_atomic(&path, png)
}

/// Moves an image to another tab, renaming it if the name is taken there; returns the final name.
#[tauri::command(async)]
fn move_image(state: State<Gallery>, from: String, name: String, to: String) -> Result<String, String> {
    let root = root(&state);
    let src = tab_dir(root.clone(), &from)?.join(plain(&name)?);
    let dir = tab_dir(root, &to)?;
    let _naming = NAMING.lock().unwrap();
    let moved = if dir.join(&name).exists() { free_png(&dir)? } else { name };
    fs::rename(src, dir.join(&moved)).map_err(err)?;
    Ok(moved)
}

#[tauri::command(async)]
fn create_tab(state: State<Gallery>, name: String) -> Result<(), String> {
    fs::create_dir(root(&state).join(plain(name.trim())?)).map_err(err)
}

/// Removes an empty tab folder only; non-empty folders are refused by the OS call.
#[tauri::command(async)]
fn delete_tab(state: State<Gallery>, name: String) -> Result<(), String> {
    fs::remove_dir(root(&state).join(plain(&name)?)).map_err(|_| "비어 있는 탭만 삭제할 수 있어요".to_string())
}

#[tauri::command(async)]
fn rename_tab(state: State<Gallery>, from: String, to: String) -> Result<(), String> {
    let root = root(&state);
    let (from, to) = (plain(&from)?, plain(to.trim())?);
    let target = root.join(to);
    // Names are case-insensitive on disk: a case-only rename finds its own folder at `target`.
    if from.to_lowercase() != to.to_lowercase() && target.exists() {
        return Err("같은 이름의 탭이 이미 있어요".into());
    }
    fs::rename(root.join(from), target).map_err(err)
}

/// Opens the gallery folder in Explorer, or the folder of `tab` when given (`""` = root tab).
#[tauri::command]
fn reveal_gallery(state: State<Gallery>, tab: Option<String>) -> Result<(), String> {
    let dir = tab_dir(root(&state), tab.as_deref().unwrap_or(""))?;
    std::process::Command::new("explorer")
        // Quoted as one argument: Explorer splits an unquoted path at commas.
        .raw_arg(format!("\"{}\"", dir.display()))
        .spawn()
        .map(|_| ())
        .map_err(err)
}

/// Downloads the release `tag` and installs it, then the app exits and starts again as the new
/// version. Installed copy: runs the NSIS installer (`/P` progress only, `/UPDATE` no prompts,
/// `/R` relaunch). Portable exe (no `uninstall.exe` beside it): swaps itself with the release exe.
/// Only `tag` is caller-supplied and must look like `v1.2.3`, so the URL can only point at this
/// project's release assets. The download uses `curl.exe` (ships with Windows 10+), no extra crate.
#[tauri::command]
async fn install_update(app: tauri::AppHandle, tag: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || apply_update(&tag))
        .await
        .map_err(err)??;
    app.exit(0);
    Ok(())
}

fn apply_update(tag: &str) -> Result<(), String> {
    use std::{io::Read, process::Command};
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const DETACHED_PROCESS: u32 = 0x0000_0008;

    if cfg!(debug_assertions) {
        // `current_exe` would be the cargo debug binary, which must not be replaced.
        return Err("개발 빌드는 업데이트하지 않아요".into());
    }

    let valid_tag = tag.strip_prefix('v').is_some_and(|v| {
        let parts: Vec<&str> = v.split('.').collect();
        parts.len() == 3 && parts.iter().all(|p| (1..=5).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_digit()))
    });
    if !valid_tag {
        return Err(format!("잘못된 버전: {tag}"));
    }
    let exe = std::env::current_exe().map_err(err)?;
    let dir = exe.parent().ok_or("exe 폴더를 찾을 수 없어요")?;
    let installed = dir.join("uninstall.exe").is_file();
    let asset = if installed {
        format!("broke_emoji-{tag}-setup.exe")
    } else {
        format!("broke_emoji-{tag}.exe")
    };
    // Portable: next to the exe so the swap is a same-volume rename.
    let dest = if installed { std::env::temp_dir().join(&asset) } else { exe.with_extension("exe.new") };

    let curl = Path::new(&std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into()))
        .join("System32")
        .join("curl.exe");
    let status = Command::new(curl)
        // HTTPS only, redirects included (GitHub serves assets from another host).
        .args(["-L", "-f", "-sS", "--proto", "=https", "--proto-redir", "=https", "--max-time", "600", "-o"])
        .arg(&dest)
        .arg(format!("{RELEASE_DOWNLOAD}/{tag}/{asset}"))
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .map_err(|e| format!("다운로드를 시작할 수 없어요: {e}"))?;
    // A real Windows executable of plausible size, not an error page.
    let mut magic = [0u8; 2];
    let intact = status.success()
        && fs::metadata(&dest).is_ok_and(|m| m.len() > 1_000_000)
        && fs::File::open(&dest).and_then(|mut f| f.read_exact(&mut magic)).is_ok()
        && &magic == b"MZ";
    if !intact {
        let _ = fs::remove_file(&dest);
        return Err("업데이트를 다운로드하지 못했어요".into());
    }

    if installed {
        Command::new(&dest)
            .args(["/P", "/UPDATE", "/R"])
            .creation_flags(DETACHED_PROCESS)
            .spawn()
            .map_err(|e| format!("설치 프로그램을 실행할 수 없어요: {e}"))?;
    } else {
        // A running exe can be renamed but not overwritten.
        let old = exe.with_extension("exe.old");
        let _ = fs::remove_file(&old);
        fs::rename(&exe, &old).map_err(err)?;
        if let Err(e) = fs::rename(&dest, &exe) {
            let _ = fs::rename(&old, &exe);
            return Err(err(e));
        }
        if let Err(e) = Command::new(&exe).arg(UPDATED_ARG).creation_flags(DETACHED_PROCESS).spawn() {
            let _ = fs::rename(&exe, &dest);
            let _ = fs::rename(&old, &exe);
            return Err(format!("새 버전을 시작할 수 없어요: {e}"));
        }
    }
    Ok(())
}

/// Puts an opaque RGBA bitmap on the clipboard as image data (not a file path).
/// The pixels arrive as the raw request body; `width`/`height` as headers.
#[tauri::command]
fn copy_image(request: Request<'_>) -> Result<(), String> {
    let rgba = raw_body(&request)?;
    let dim = |name: &str| {
        request.headers().get(name).and_then(|v| v.to_str().ok()?.parse::<usize>().ok()).ok_or("이미지 크기가 없어요")
    };
    let (width, height) = (dim("width")?, dim("height")?);
    if width.checked_mul(height).and_then(|n| n.checked_mul(4)) != Some(rgba.len()) {
        return Err("이미지 크기가 맞지 않아요".into());
    }
    arboard::Clipboard::new()
        .and_then(|mut c| {
            c.set_image(arboard::ImageData {
                width,
                height,
                bytes: Cow::Borrowed(rgba),
            })
        })
        .map_err(err)
}

/// Writes the composited PNG to `<data>/drag/` and starts an OS file drag
/// (CF_HDROP), so it can be dropped into a KakaoTalk chat like a file from Explorer.
/// The drop target may read the file later (e.g. after a send confirmation), so
/// files are only cleared on the next app start.
#[tauri::command]
fn start_drag(window: WebviewWindow, data: State<DataDir>, request: Request<'_>) -> Result<(), String> {
    let png = raw_body(&request)?;
    let dir = data.0.join("drag");
    fs::create_dir_all(&dir).map_err(err)?;
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map_err(err)?.as_millis();
    let path = dir.join(format!("{APP_NAME}_{stamp}.png"));
    fs::write(&path, png).map_err(err)?;
    // DoDragDrop runs a modal loop and must be on the UI thread.
    let w = window.clone();
    window
        .run_on_main_thread(move || {
            // If the button was already released (very quick fling), DoDragDrop would
            // wait for the next click and drop wherever the cursor happens to be.
            if !left_button_down() {
                return;
            }
            let _ = drag::start_drag(
                &w,
                drag::DragItem::Files(vec![path.clone()]),
                drag::Image::File(path),
                |_, _| {},
                drag::Options::default(),
            );
        })
        .map_err(err)
}

fn key_down(vk: u16) -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
    // SAFETY: plain Win32 call without pointers.
    (unsafe { GetAsyncKeyState(vk as i32) } as u16) & 0x8000 != 0
}

fn left_button_down() -> bool {
    key_down(windows_sys::Win32::UI::Input::KeyboardAndMouse::VK_LBUTTON)
}

/// Screen eyedropper. WebView2 exposes `EyeDropper` but `open()` aborts at once,
/// so this reads the pixel under the cursor directly: streams the live color to
/// `on_move`, returns it on the next left click, `None` on Esc or after 60 s.
/// A small click-through swatch window follows the cursor so the user can see
/// that picking is active. The click itself still reaches the window underneath.
#[tauri::command]
async fn pick_screen_color(
    app: tauri::AppHandle,
    data: State<'_, DataDir>,
    on_move: tauri::ipc::Channel<String>,
) -> Result<Option<String>, String> {
    use std::time::{Duration, Instant};
    use tauri::PhysicalPosition;
    use windows_sys::Win32::{
        Foundation::POINT,
        Graphics::Gdi::{GetDC, GetPixel, ReleaseDC, CLR_INVALID},
        UI::{Input::KeyboardAndMouse::VK_ESCAPE, WindowsAndMessaging::GetCursorPos},
    };

    // Offset keeps the swatch out from under the cursor (it would be sampled otherwise).
    const OFFSET: i32 = 20;
    let swatch = match app.get_webview_window("picker") {
        Some(w) => w,
        None => WebviewWindowBuilder::new(&app, "picker", WebviewUrl::App("picker.html".into()))
            .inner_size(132.0, 36.0)
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .resizable(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .focused(false)
            .visible(false)
            // Must match the main window: WebView2 allows one profile per process.
            .data_directory(data.0.join("webview"))
            .build()
            .map_err(err)?,
    };
    let _ = swatch.set_ignore_cursor_events(true);

    let result = tauri::async_runtime::spawn_blocking({
        let swatch = swatch.clone();
        move || {
            let tick = Duration::from_millis(16);
            // The click on the eyedropper button itself must not count.
            while left_button_down() {
                std::thread::sleep(tick);
            }
            // SAFETY: screen DC (null window) is released before returning.
            let dc = unsafe { GetDC(std::ptr::null_mut()) };
            let deadline = Instant::now() + Duration::from_secs(60);
            let mut last: Option<String> = None;
            let mut last_pt = (i32::MIN, i32::MIN);
            let result = loop {
                if key_down(VK_ESCAPE) || Instant::now() > deadline {
                    break None;
                }
                // Use the color sampled before the press: pressing can change hover visuals.
                if left_button_down() {
                    break last;
                }
                let mut pt = POINT { x: 0, y: 0 };
                // SAFETY: `pt` is a valid out pointer; `dc` is the screen DC.
                let color = unsafe {
                    if GetCursorPos(&mut pt) == 0 {
                        CLR_INVALID
                    } else {
                        GetPixel(dc, pt.x, pt.y)
                    }
                };
                if (pt.x, pt.y) != last_pt {
                    last_pt = (pt.x, pt.y);
                    let _ = swatch.set_position(PhysicalPosition::new(pt.x + OFFSET, pt.y + OFFSET));
                }
                if color != CLR_INVALID {
                    // COLORREF is 0x00BBGGRR.
                    let hex = format!("#{:02x}{:02x}{:02x}", color & 0xff, (color >> 8) & 0xff, (color >> 16) & 0xff);
                    if last.as_deref() != Some(hex.as_str()) {
                        let _ = on_move.send(hex.clone());
                        let _ = swatch.eval(format!("show('{hex}')"));
                        if last.is_none() {
                            let _ = swatch.show();
                        }
                        last = Some(hex);
                    }
                }
                std::thread::sleep(tick);
            };
            // SAFETY: matches the GetDC above.
            unsafe { ReleaseDC(std::ptr::null_mut(), dc) };
            result
        }
    })
    .await
    .map_err(err);
    // Destroy rather than hide: a hidden window would keep the app alive after the
    // main window is closed.
    let _ = swatch.destroy();
    result
}

/// Docks the gallery beside the active KakaoTalk chat room (`left`: preferred side).
#[tauri::command]
fn set_dock(on: bool, left: bool) {
    dock::set(on, left);
}

const TRAY_ID: &str = "main";

/// Tray icon (open / quit): always present, keeps the app reachable while the
/// gallery is hidden in the background.
fn tray(app: &tauri::AppHandle) -> tauri::Result<()> {
    use tauri::{
        menu::{Menu, MenuItem},
        tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    };
    let menu = Menu::with_items(
        app,
        &[
            &MenuItem::with_id(app, "open", "열기", true, None::<&str>)?,
            &MenuItem::with_id(app, "quit", "종료", true, None::<&str>)?,
        ],
    )?;
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip(APP_NAME)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, e| match e.id.as_ref() {
            "open" => show_main(app),
            _ => app.exit(0),
        })
        .on_tray_icon_event(|tray, e| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
                show_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app).map(|_| ())
}

fn show_main(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";

/// Starts the app at Windows sign-in (`HKCU\...\Run`, no admin needed) or stops it.
/// The value is rewritten on every start while enabled, so a moved exe keeps working.
#[tauri::command]
fn set_autostart(on: bool) -> Result<(), String> {
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegDeleteValueW, RegOpenKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE, REG_SZ,
    };
    let (key_name, value_name) = (wide(RUN_KEY), wide(APP_NAME));
    // SAFETY: NUL-terminated UTF-16 buffers outlive the calls; `key` is closed below.
    unsafe {
        let mut key: HKEY = std::ptr::null_mut();
        let rc = RegOpenKeyExW(HKEY_CURRENT_USER, key_name.as_ptr(), 0, KEY_SET_VALUE, &mut key);
        if rc != 0 {
            return Err(format!("레지스트리를 열 수 없어요 ({rc})"));
        }
        let rc = if on {
            let exe = std::env::current_exe().map_err(err)?;
            let cmd = wide(&format!("\"{}\" {AUTOSTART_ARG}", exe.display()));
            RegSetValueExW(key, value_name.as_ptr(), 0, REG_SZ, cmd.as_ptr() as *const u8, (cmd.len() * 2) as u32)
        } else {
            // Not found is fine: already off.
            match RegDeleteValueW(key, value_name.as_ptr()) {
                2 => 0,
                rc => rc,
            }
        };
        RegCloseKey(key);
        if rc != 0 {
            return Err(format!("자동 실행을 바꿀 수 없어요 ({rc})"));
        }
    }
    Ok(())
}

/// Opens (or focuses) the separate settings window (`settings.html`), handed the current
/// settings.json; the windows sync via the `settings-changed` event.
#[tauri::command]
async fn open_settings(app: tauri::AppHandle, data: State<'_, DataDir>) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("settings") {
        let _ = w.unminimize();
        return w.set_focus().map_err(err);
    }
    let settings = fs::read_to_string(data.0.join("settings.json")).unwrap_or_default();
    let mut builder = WebviewWindowBuilder::new(&app, "settings", WebviewUrl::App("settings.html".into()));
    // Owned by the gallery window so it stays above it (also when docked over KakaoTalk).
    if let Some(main) = app.get_webview_window("main") {
        builder = builder.parent(&main).map_err(err)?;
    }
    builder
        .title(format!("{APP_NAME} 설정"))
        // Most settings fit on a 1080p screen; the rest scrolls.
        .inner_size(360.0, 820.0)
        .min_inner_size(320.0, 400.0)
        .disable_drag_drop_handler()
        // Must match the main window: WebView2 allows one profile per process.
        .data_directory(data.0.join("webview"))
        .initialization_script(format!("window.__SETTINGS__ = {settings:?};"))
        .build()
        .map(|_| ())
        .map_err(err)
}

/// Opens the crop / erase editor (`editor.html`) for one image in its own window, so a
/// small docked gallery need not be resized for editing. An open editor is retargeted
/// through the `editor-open` event (it asks first when it has unsaved edits).
/// `width`/`height`: the size the editor was last left at (kept in settings).
#[tauri::command]
async fn open_editor(
    app: tauri::AppHandle,
    data: State<'_, DataDir>,
    mode: String,
    tab: String,
    name: String,
    width: f64,
    height: f64,
) -> Result<(), String> {
    if mode != "crop" && mode != "erase" {
        return Err("알 수 없는 편집 방식이에요".into());
    }
    if !tab.is_empty() {
        plain(&tab)?;
    }
    plain(&name)?;
    if let Some(w) = app.get_webview_window("editor") {
        let _ = w.unminimize();
        w.set_focus().map_err(err)?;
        return w.emit("editor-open", EditTarget { mode, tab, name }).map_err(err);
    }
    let settings = fs::read_to_string(data.0.join("settings.json")).unwrap_or_default();
    let mut builder = WebviewWindowBuilder::new(&app, "editor", WebviewUrl::App("editor.html".into()));
    // Owned by the gallery window so it stays above it (also when docked over KakaoTalk).
    if let Some(main) = app.get_webview_window("main") {
        builder = builder.parent(&main).map_err(err)?;
    }
    builder
        .title(format!("{APP_NAME} 편집"))
        .inner_size(width, height)
        .min_inner_size(400.0, 360.0)
        .center()
        .disable_drag_drop_handler()
        // Must match the main window: WebView2 allows one profile per process.
        .data_directory(data.0.join("webview"))
        .initialization_script(format!(
            "window.__SETTINGS__ = {settings:?}; window.__EDIT__ = {{ mode: {mode:?}, tab: {tab:?}, name: {name:?} }};"
        ))
        .build()
        .map(|_| ())
        .map_err(err)
}

/// Allows one instance: a second launch brings the running one to the front
/// (it may be hidden in the tray) and returns false.
fn single_instance() -> bool {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS},
        System::Threading::CreateMutexW,
        UI::WindowsAndMessaging::{FindWindowW, SetForegroundWindow, ShowWindow, SW_RESTORE, SW_SHOW},
    };
    let name = wide(INSTANCE);
    // After a portable self-update the old process is still exiting: retry for up to 5 s.
    let attempts = if std::env::args().any(|a| a == UPDATED_ARG) { 50 } else { 1 };
    // SAFETY: NUL-terminated UTF-16 buffers; the mutex handle is kept until exit on purpose.
    unsafe {
        for attempt in 1..=attempts {
            let mutex = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
            if GetLastError() != ERROR_ALREADY_EXISTS {
                return true;
            }
            if attempt < attempts {
                // A mutex lives until its last handle closes, so ours must go before retrying.
                CloseHandle(mutex);
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
        }
        // By window class: a title search could hit an Explorer window showing a "거지티콘" folder.
        let w = FindWindowW(name.as_ptr(), std::ptr::null());
        if !w.is_null() {
            ShowWindow(w, SW_SHOW);
            ShowWindow(w, SW_RESTORE);
            SetForegroundWindow(w);
        }
        false
    }
}

fn main() {
    if !single_instance() {
        return;
    }
    let hidden = std::env::args().any(|a| a == AUTOSTART_ARG);
    let Ok(exe) = std::env::current_exe() else { fail("실행 파일 위치를 찾을 수 없어요.") };
    let data = exe.with_file_name(format!("{APP_NAME}_data"));
    if let Err(e) = fs::create_dir_all(&data) {
        fail(&format!(
            "데이터 폴더를 만들 수 없어요. {APP_NAME}.exe를 쓰기 권한이 있는 폴더로 옮겨 주세요.\n\n{}\n{e}",
            data.display()
        ));
    }
    let _ = fs::remove_dir_all(data.join("drag"));
    // Leftover of a portable self-update (the old exe was renamed while it ran).
    let _ = fs::remove_file(exe.with_extension("exe.old"));
    // Installers downloaded by earlier updates (one still exiting goes on a later start).
    std::thread::spawn(|| {
        for e in fs::read_dir(std::env::temp_dir()).into_iter().flatten().flatten() {
            let name = e.file_name();
            let name = name.to_string_lossy();
            if name.starts_with("broke_emoji-") && name.ends_with("-setup.exe") {
                let _ = fs::remove_file(e.path());
            }
        }
    });
    // Handed to the page before main.js runs; parsed (and validated) there.
    let settings = fs::read_to_string(data.join("settings.json")).unwrap_or_default();

    tauri::Builder::default()
        .manage(Gallery(Mutex::new(PathBuf::new())))
        .invoke_handler(tauri::generate_handler![
            open_gallery,
            save_settings,
            load_lists,
            save_lists,
            list_tabs,
            gallery_stamp,
            read_image,
            save_image,
            delete_image,
            create_tab,
            delete_tab,
            move_image,
            replace_image,
            rename_tab,
            reveal_gallery,
            copy_image,
            start_drag,
            pick_screen_color,
            set_dock,
            set_autostart,
            open_settings,
            open_editor,
            install_update
        ])
        .setup(move |app| {
            let webview_dir = data.join("webview");
            app.manage(DataDir(data));
            let main_window = WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
                .title(APP_NAME)
                // Found by class (not title) when a second launch shows this window.
                .window_classname(INSTANCE)
                // 4 × 70px cells + 3 × 10px gaps + 2 × 12px padding + 6px scrollbar.
                .inner_size(340.0, 320.0)
                .min_inner_size(340.0, 320.0)
                .visible(!hidden)
                .disable_drag_drop_handler()
                .data_directory(webview_dir)
                .initialization_script(format!("window.__SETTINGS__ = {settings:?};"))
                .build()?;
            tray(app.handle())?;
            dock::start(main_window.hwnd()?.0, hidden);
            // Closing the gallery quits the app even if the settings window is open.
            let handle = app.handle().clone();
            main_window.on_window_event(move |e| {
                if let tauri::WindowEvent::Destroyed = e {
                    handle.exit(0);
                }
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .unwrap_or_else(|e| fail(&format!("{APP_NAME}을 시작할 수 없어요.\n\n{e}")));
}
