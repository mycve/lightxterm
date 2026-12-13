use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder, Window, WindowEvent};

#[tauri::command]
pub(crate) async fn terminal_window(
    window: Window,
    token: String,
    close: bool,
) -> Result<(), String> {
    if window.label() != "main"
        || token.len() != 32
        || !token.bytes().all(|c| c.is_ascii_hexdigit())
    {
        return Err("Invalid window request".into());
    }
    let label = format!("terminal-{token}");
    if close {
        if let Some(child) = window.get_webview_window(&label) {
            child
                .destroy()
                .map_err(|_| "Could not close terminal window")?;
        }
        return Ok(());
    }
    let child = WebviewWindowBuilder::new(
        window.app_handle(),
        label,
        WebviewUrl::App("index.html".into()),
    )
    .title("LightXTerm")
    .initialization_script(format!("window.terminalView = '{token}'"))
    .inner_size(900., 600.)
    .min_inner_size(400., 260.)
    .build()
    .map_err(|_| "Could not open terminal window")?;
    let app = window.app_handle().clone();
    child.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            let app = app.clone();
            let token = token.clone();
            // Tauri still holds the window registry during destruction.
            tauri::async_runtime::spawn(async move {
                let _ = app.emit_to("main", &format!("terminal-closed-{token}"), ());
            });
        }
    });
    Ok(())
}

pub(crate) fn close_children(window: &Window, event: &WindowEvent) {
    if window.label() == "main" && matches!(event, WindowEvent::Destroyed) {
        if let Ok(mut shells) = window.state::<crate::AppState>().local_shells.lock() {
            for (_, handle) in shells.drain() {
                handle.stop();
            }
        }
        let app = window.app_handle().clone();
        tauri::async_runtime::spawn(async move {
            for (label, child) in app.webview_windows() {
                if label.starts_with("terminal-") {
                    let _ = child.destroy();
                }
            }
        });
    }
}
