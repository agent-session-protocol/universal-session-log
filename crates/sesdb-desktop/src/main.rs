mod daemon;

use daemon::Daemon;
use serde_json::{json, Value};
use std::{
    env, fs,
    path::{Path, PathBuf},
};
use tauri::{
    menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder},
    tray::TrayIconBuilder,
    webview::DownloadEvent,
    Manager, Runtime, WebviewUrl, WebviewWindowBuilder,
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const TITLE: &str = "SESDB Workbench";

#[derive(Default)]
struct Options {
    smoke: bool,
    home: Option<PathBuf>,
}
impl Options {
    fn parse(mut args: impl Iterator<Item = std::ffi::OsString>) -> Result<Self> {
        let mut options = Self::default();
        while let Some(arg) = args.next() {
            if arg == "--headless-smoke" {
                options.smoke = true;
            } else if arg == "--home" {
                let path = args
                    .next()
                    .filter(|v| !v.is_empty())
                    .ok_or("--home requires a directory")?;
                options.home = Some(path.into());
            } else if !arg.to_string_lossy().starts_with("-psn_") {
                return Err("Usage: sesdb-desktop [--headless-smoke] [--home <directory>]".into());
            }
        }
        Ok(options)
    }
}

#[tauri::command]
fn workbench_info() -> Value {
    json!({"title":TITLE,"version":env!("CARGO_PKG_VERSION"),"platform":env::consts::OS})
}

fn host<R: Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    builder.invoke_handler(tauri::generate_handler![workbench_info])
}

/// The real generated context (including icon and ACL), the production invoke
/// handler, and an in-memory Tauri runtime. No NSApplication or Wry event loop.
#[cfg(any(test, feature = "smoke-test"))]
fn verify_ipc() -> Result<()> {
    let ctx: tauri::Context<tauri::test::MockRuntime> = tauri::generate_context!();
    let icon = ctx.default_window_icon().ok_or("Missing window icon")?;
    if ctx.config().identifier != "dev.usl.sesdb"
        || ctx.config().product_name.as_deref() != Some(TITLE)
        || icon.width() == 0
        || icon.width() != icon.height()
        || icon.rgba().len() != (icon.width() * icon.height() * 4) as usize
    {
        return Err("Invalid Tauri context".into());
    }
    let app = host(tauri::test::mock_builder()).build(ctx)?;
    let webview = WebviewWindowBuilder::new(&app, "main", Default::default())
        .visible(false)
        .build()?;
    let result = tauri::test::get_ipc_response(
        &webview,
        tauri::webview::InvokeRequest {
            cmd: "workbench_info".into(),
            callback: tauri::ipc::CallbackFn(0),
            error: tauri::ipc::CallbackFn(1),
            url: "tauri://localhost".parse()?,
            body: tauri::ipc::InvokeBody::default(),
            headers: Default::default(),
            invoke_key: tauri::test::INVOKE_KEY.into(),
        },
    )
    .map_err(|e| format!("IPC failed: {e}"))?
    .deserialize::<Value>()?;
    if result != workbench_info() {
        return Err("IPC response mismatch".into());
    }
    Ok(())
}

fn smoke(directory: Option<PathBuf>) -> Result<()> {
    // Even a supplied --home is only a parent. Never attach to an existing
    // daemon or place test data in a user's active database.
    let mut temp = tempfile::Builder::new();
    temp.prefix("sesdb-desktop-smoke-");
    let root = if let Some(dir) = directory {
        fs::create_dir_all(&dir)?;
        temp.tempdir_in(dir)?
    } else {
        temp.tempdir()?
    };
    #[cfg(feature = "smoke-test")]
    verify_ipc()?;
    let mut daemon = Daemon::open(root.path().to_owned(), true)?;
    // Exercise the attach path without relinquishing the original child.
    let mut attached = Daemon::open(root.path().to_owned(), false)?;
    if attached.url != daemon.url {
        return Err("Attached to the wrong daemon".into());
    }
    attached.shutdown()?;
    let writable_targets = daemon.verify_ui()?;
    daemon.shutdown()?;
    if root.path().join("run/daemon.json").exists() {
        return Err("Daemon descriptor still exists".into());
    }
    root.close()?;
    println!(
        "{}",
        json!({
            "ok":true,"binaryBytes":fs::metadata(env::current_exe()?)?.len(),
            "writableTargets":writable_targets,"daemonUrl":daemon.url,"uiVerified":true,"cookieVerified":true,"ipcVerified":cfg!(feature="smoke-test"),"attachVerified":true
        })
    );
    Ok(())
}

fn reveal(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

// On macOS Wry cancels download links unless a download handler is
// installed. Accept only workbench-created Blob URLs, in the system Downloads
// directory. WKWebView suggests a unique name when a prior export exists.
fn allow_export(page: &tauri::Url, url: &tauri::Url, downloads: &Path, destination: &Path) -> bool {
    url.scheme() == "blob"
        && url.origin() == page.origin()
        && downloads.is_absolute()
        && destination.parent() == Some(downloads)
        && matches!(
            destination.extension().and_then(|v| v.to_str()),
            Some("html" | "csv" | "json" | "jsonl")
        )
        && matches!(destination.symlink_metadata(), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
}

fn install_workbench(app: &mut tauri::App, url: tauri::Url) -> Result<()> {
    let shell = SubmenuBuilder::new(app, TITLE)
        .about(None)
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;
    let edit = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    let find = MenuItemBuilder::with_id("recall", "Search sessions…")
        .accelerator("CmdOrCtrl+K")
        .build(app)?;
    let sql = MenuItemBuilder::with_id("playground", "Query playground")
        .accelerator("CmdOrCtrl+2")
        .build(app)?;
    let open = MenuItemBuilder::with_id("open", "Open traces…")
        .accelerator("CmdOrCtrl+O")
        .build(app)?;
    let refresh = MenuItemBuilder::with_id("refresh", "Reload workbench")
        .accelerator("CmdOrCtrl+R")
        .build(app)?;
    let view = SubmenuBuilder::new(app, "Workbench")
        .items(&[&open, &find, &sql, &refresh])
        .separator()
        .minimize()
        .close_window()
        .build()?;
    app.set_menu(
        MenuBuilder::new(app)
            .items(&[&shell, &edit, &view])
            .build()?,
    )?;
    let menu = MenuBuilder::new(app)
        .text("show", "Show workbench")
        .text("recall", "Search sessions…")
        .text("hide", "Hide workbench")
        .separator()
        .text("exit", "Quit SESDB")
        .build()?;
    TrayIconBuilder::with_id("sesdb")
        .icon(
            app.default_window_icon()
                .ok_or("No workbench icon")?
                .clone(),
        )
        .tooltip(TITLE)
        .menu(&menu)
        .build(app)?;
    let origin = url.clone();
    let console = url.join("/console")?;
    WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url.clone()))
        .title(TITLE)
        .inner_size(1350.0, 880.0)
        .min_inner_size(760.0, 550.0)
        .center()
        .prevent_overflow()
        .disable_drag_drop_handler()
        .on_navigation(move |target| target == &url || target == &console)
        .on_download(move |webview, event| match event {
            DownloadEvent::Requested { url, destination } => webview
                .path()
                .download_dir()
                .is_ok_and(|dir| allow_export(&origin, &url, &dir, destination)),
            DownloadEvent::Finished { success, .. } => {
                let _ = webview.eval(format!(
                    "window.dispatchEvent(new CustomEvent('sesdb-download',{{detail:{success}}}))"
                ));
                true
            }
            _ => false,
        })
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .build()?;
    Ok(())
}

fn handle_menu(app: &tauri::AppHandle, event: tauri::menu::MenuEvent) {
    if let Some(window) = app.get_webview_window("main") {
        match event.id().as_ref() {
            "show" => reveal(app),
            "hide" => {
                let _ = window.hide();
            }
            "exit" => app.exit(0),
            "refresh" => {
                let _ = window.reload();
            }
            "recall" | "open" | "playground" => {
                reveal(app);
                let action = event.id().as_ref();
                let _ = window.eval(format!(
                    "window.dispatchEvent(new CustomEvent('sesdb-menu',{{detail:'{action}'}}))"
                ));
            }
            _ => (),
        }
    }
}

fn desktop(mut daemon: Daemon) -> Result<()> {
    let url: tauri::Url = daemon.browser_url()?.parse()?;
    let app = host(tauri::Builder::default())
        .setup(move |app| install_workbench(app, url))
        .on_menu_event(handle_menu)
        .on_window_event(|w, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = w.hide();
            }
        })
        .build(tauri::generate_context!())?;
    // run_return permits an orderly shutdown even when Quit originated in
    // the system menu. Attached daemons have no child handle.
    let exit = app.run_return(|app, event| {
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen { .. } = event {
            reveal(app);
        }
    });
    daemon.shutdown()?;
    if exit != 0 {
        return Err(format!("Window exited with code {exit}").into());
    }
    Ok(())
}

fn main() -> Result<()> {
    let options = Options::parse(env::args_os().skip(1))?;
    if options.smoke {
        return smoke(options.home);
    }
    let home = options
        .home
        .or_else(|| env::var_os("SESDB_HOME").map(PathBuf::from))
        .or_else(|| env::var_os("HOME").map(|v| PathBuf::from(v).join(".sesdb")))
        .ok_or("Missing HOME or SESDB_HOME")?;
    desktop(Daemon::open(home, false)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn headless_command_invokes_real_handler_with_generated_context() {
        verify_ipc().unwrap();
    }
    #[test]
    fn only_new_workbench_exports_in_downloads_are_permitted() {
        let dir = tempfile::tempdir().unwrap();
        let page = "http://127.0.0.1:4203/console".parse().unwrap();
        let blob = "blob:http://127.0.0.1:4203/9cfa".parse().unwrap();
        let dest = dir.path().join("session (1).usf.json");
        assert!(allow_export(&page, &blob, dir.path(), &dest));
        for key in [
            "blob:http://127.0.0.1:4204/9cfa",
            "http://127.0.0.1:4203/other",
        ] {
            assert!(!allow_export(
                &page,
                &key.parse().unwrap(),
                dir.path(),
                &dest
            ));
        }
        for name in ["../sibling.json", "script.sh", "other/document.html"] {
            assert!(!allow_export(
                &page,
                &blob,
                dir.path(),
                &dir.path().join(name)
            ));
        }
        fs::write(&dest, "prior").unwrap();
        assert!(!allow_export(&page, &blob, dir.path(), &dest));
    }

    #[test]
    fn cli_requires_a_value_for_home() {
        assert!(Options::parse(["--home".into()].into_iter()).is_err());
        let args = Options::parse(
            [
                "--headless-smoke".into(),
                "--home".into(),
                "/tmp/a b".into(),
            ]
            .into_iter(),
        )
        .unwrap();
        assert!(args.smoke);
        assert_eq!(args.home, Some(PathBuf::from("/tmp/a b")));
    }
}
