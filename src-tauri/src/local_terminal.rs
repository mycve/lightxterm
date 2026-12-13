use crate::{decode_shell_output, home_dir, AppState, ShellDisconnected, ShellOutput};
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, PtySize};
use serde::Deserialize;
use std::{
    io::{Read, Write},
    sync::mpsc,
    thread,
};
use tauri::{Emitter, Manager, Window};

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub(crate) enum Event {
    Input { data: String },
    Resize { cols: u16, rows: u16 },
    Close,
}

pub(crate) struct Handle {
    tx: mpsc::Sender<Event>,
    killer: Box<dyn ChildKiller + Send + Sync>,
}

impl Handle {
    pub(super) fn stop(mut self) {
        let _ = self.killer.kill();
    }
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        cols: cols.max(1),
        rows: rows.max(1),
        ..Default::default()
    }
}

#[tauri::command]
pub(crate) fn local_shell_event(window: Window, id: String, event: Event) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Invalid terminal window".into());
    }
    let state = window.state::<AppState>();
    let mut shells = state
        .local_shells
        .lock()
        .map_err(|_| "Terminal unavailable")?;
    if matches!(event, Event::Close) {
        if let Some(handle) = shells.remove(&id) {
            handle.stop();
        }
        return Ok(());
    }
    shells
        .get(&id)
        .ok_or("Terminal closed")?
        .tx
        .send(event)
        .map_err(|_| "Terminal closed".into())
}

#[tauri::command]
pub(crate) async fn open_local_shell(
    window: Window,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    if window.label() != "main" || !id.starts_with("local-") {
        return Err("Invalid terminal request".into());
    }
    tauri::async_runtime::spawn_blocking(move || launch(window, id, cols, rows))
        .await
        .map_err(|_| "Local terminal unavailable")?
}

fn launch(window: Window, id: String, cols: u16, rows: u16) -> Result<(), String> {
    let pty = native_pty_system()
        .openpty(size(cols, rows))
        .map_err(|_| "PTY unavailable")?;
    let mut reader = pty
        .master
        .try_clone_reader()
        .map_err(|_| "PTY reader unavailable")?;
    let mut writer = pty
        .master
        .take_writer()
        .map_err(|_| "PTY writer unavailable")?;
    #[cfg(windows)]
    let mut cmd = {
        let root = std::env::var_os("SystemRoot").ok_or("Windows directory unavailable")?;
        let mut shell = CommandBuilder::new(
            std::path::PathBuf::from(root).join("System32/WindowsPowerShell/v1.0/powershell.exe"),
        );
        shell.arg("-NoLogo");
        shell
    };
    #[cfg(not(windows))]
    let mut cmd = CommandBuilder::new_default_prog();
    cmd.env("TERM", "xterm-256color");
    if let Some(home) = home_dir() {
        cmd.cwd(home);
    }
    let (tx, rx) = mpsc::channel();
    let mut child = {
        let state = window.state::<AppState>();
        let mut shells = state
            .local_shells
            .lock()
            .map_err(|_| "Terminal unavailable")?;
        if shells.contains_key(&id) {
            return Err("Terminal already open".into());
        }
        let child = pty
            .slave
            .spawn_command(cmd)
            .map_err(|_| "Shell unavailable")?;
        shells.insert(
            id.clone(),
            Handle {
                tx,
                killer: child.clone_killer(),
            },
        );
        child
    };
    drop(pty.slave);

    // Keep input and resize ordered without blocking the WebView on PTY writes.
    thread::spawn(move || {
        for event in rx {
            match event {
                Event::Input { data } => {
                    if writer.write_all(data.as_bytes()).is_err() {
                        break;
                    }
                }
                Event::Resize { cols, rows } => {
                    let _ = pty.master.resize(size(cols, rows));
                }
                Event::Close => break,
            }
        }
    });
    let output_window = window.clone();
    let output_id = id.clone();
    let output = thread::spawn(move || {
        let mut decoder = encoding_rs::UTF_8.new_decoder_without_bom_handling();
        let mut buf = [0; 8192];
        loop {
            let n = match reader.read(&mut buf) {
                Ok(n) => n,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => 0,
            };
            let data = decode_shell_output(&mut decoder, &buf[..n], n == 0);
            if !data.is_empty() {
                let _ = output_window.emit_to(
                    "main",
                    "shell_output",
                    ShellOutput {
                        id: output_id.clone(),
                        data,
                    },
                );
            }
            if n == 0 {
                break;
            }
        }
    });
    thread::spawn(move || {
        let _ = child.wait();
        let state = window.state::<AppState>();
        if let Ok(mut shells) = state.local_shells.lock() {
            if shells.remove(&id).is_none() {
                return;
            }
        }
        let _ = output.join();
        let _ = window.emit_to(
            "main",
            "shell_disconnected",
            ShellDisconnected {
                id,
                reason: "exit".into(),
                retryable: false,
            },
        );
    });
    Ok(())
}
