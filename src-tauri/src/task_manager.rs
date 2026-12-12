use serde::Serialize;
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Condvar, Mutex,
    },
    time::Duration,
};
use tauri::{Emitter, Window};

#[derive(Default)]
pub struct TaskManager {
    tasks: Mutex<HashMap<String, TaskControl>>,
}

enum TaskControl {
    Stop(Arc<AtomicBool>),
    Sftp(Arc<SftpTaskControl>),
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum Phase {
    #[default]
    Running,
    Paused,
    Cancelled,
}

#[derive(Default)]
struct PauseState {
    phase: Phase,
    generation: u64,
}

#[derive(Default)]
pub struct SftpTaskControl {
    state: Mutex<PauseState>,
    wake: Condvar,
}

impl SftpTaskControl {
    pub fn check_cancelled(&self) -> Result<(), String> {
        let state = self.state.lock().map_err(|err| err.to_string())?;
        if state.phase == Phase::Cancelled { Err("Task cancelled".into()) } else { Ok(()) }
    }

    pub fn checkpoint(
        &self,
        announce_pause: impl Fn(),
        keepalive: impl Fn() -> Result<(), String>,
    ) -> Result<(), String> {
        let mut state = self.state.lock().map_err(|err| err.to_string())?;
        let mut announced = None;
        while state.phase == Phase::Paused {
            if announced != Some(state.generation) {
                announce_pause();
                announced = Some(state.generation);
            }
            let (next, timeout) = self.wake.wait_timeout(state, Duration::from_secs(10))
                .map_err(|err| err.to_string())?;
            state = next;
            if timeout.timed_out() && state.phase == Phase::Paused {
                drop(state);
                keepalive()?;
                state = self.state.lock().map_err(|err| err.to_string())?;
            }
        }
        if state.phase == Phase::Cancelled { Err("Task cancelled".into()) } else { Ok(()) }
    }

    fn set_phase(&self, phase: Phase) -> Result<(), String> {
        let mut state = self.state.lock().map_err(|err| err.to_string())?;
        if state.phase == Phase::Cancelled && phase != Phase::Cancelled {
            return Err("Task cancelled".into());
        }
        if phase == Phase::Paused && state.phase != Phase::Paused {
            state.generation += 1;
        }
        state.phase = phase;
        self.wake.notify_all();
        Ok(())
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskProgress {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub transferred: u64,
    pub total: u64,
    pub percent: u8,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped: Option<u64>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskError {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub error: String,
}

impl TaskManager {
    pub fn register(
        &self,
        id: &str,
        _kind: &str,
        _name: &str,
        stop: Arc<AtomicBool>,
    ) -> Result<(), String> {
        self.add(id, TaskControl::Stop(stop))
    }

    pub fn register_sftp(&self, id: &str, control: Arc<SftpTaskControl>) -> Result<(), String> {
        self.add(id, TaskControl::Sftp(control))
    }

    fn add(&self, id: &str, control: TaskControl) -> Result<(), String> {
        if id.is_empty() {
            return Ok(());
        }
        let mut tasks = self
            .tasks
            .lock()
            .map_err(|err| format!("Failed to lock tasks: {err}"))?;
        if tasks.contains_key(id) {
            return Err("Task already exists".into());
        }
        tasks.insert(id.to_string(), control);
        Ok(())
    }

    pub fn unregister(&self, id: &str) {
        if id.is_empty() {
            return;
        }
        if let Ok(mut tasks) = self.tasks.lock() {
            tasks.remove(id);
        }
    }

    pub fn cancel(&self, id: &str) -> Result<(), String> {
        let tasks = self
            .tasks
            .lock()
            .map_err(|err| format!("Failed to lock tasks: {err}"))?;
        let task = tasks
            .get(id)
            .ok_or_else(|| "Task does not exist".to_string())?;
        match task {
            TaskControl::Stop(stop) => {
                stop.store(true, Ordering::SeqCst);
                Ok(())
            }
            TaskControl::Sftp(control) => control.set_phase(Phase::Cancelled),
        }
    }

    pub fn set_sftp_paused(&self, id: &str, paused: bool) -> Result<(), String> {
        let tasks = self.tasks.lock().map_err(|err| format!("Failed to lock tasks: {err}"))?;
        match tasks.get(id) {
            Some(TaskControl::Sftp(control)) => control.set_phase(if paused { Phase::Paused } else { Phase::Running }),
            Some(TaskControl::Stop(_)) => Err("Task does not support pausing".into()),
            None => Err("Task does not exist".into()),
        }
    }
}

pub fn emit_task_progress(
    window: &Window,
    id: &str,
    kind: &str,
    name: &str,
    transferred: u64,
    total: u64,
    percent: u8,
    message: impl Into<String>,
) {
    let _ = window.emit(
        "task-progress",
        TaskProgress {
            id: id.to_string(),
            kind: kind.to_string(),
            name: name.to_string(),
            transferred,
            total,
            percent,
            message: message.into(),
            skipped: None,
        },
    );
}

pub fn emit_transfer_complete(
    window: &Window,
    id: &str,
    kind: &str,
    name: &str,
    transferred: u64,
    skipped: u64,
) {
    let _ = window.emit("task-progress", TaskProgress {
        id: id.to_string(),
        kind: kind.to_string(),
        name: name.to_string(),
        transferred,
        total: transferred,
        percent: 100,
        message: "completed".into(),
        skipped: Some(skipped),
    });
}

pub fn emit_task_error(window: &Window, id: &str, kind: &str, name: &str, error: impl Into<String>) {
    let _ = window.emit(
        "task-error",
        TaskError {
            id: id.to_string(),
            kind: kind.to_string(),
            name: name.to_string(),
            error: error.into(),
        },
    );
}
