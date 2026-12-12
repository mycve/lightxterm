mod github_update;
mod ssh_auth;
mod ssh_mcp;
mod sftp_workspace;
mod task_manager;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use ssh2::Session;
use std::{
    collections::HashMap,
    env,
    fs,
    io::{Read, Seek, SeekFrom, Write},
    net::{Shutdown, TcpListener, TcpStream, ToSocketAddrs},
    path::Path,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use serde_json::json;
use task_manager::{emit_task_error, emit_task_progress, emit_transfer_complete, SftpTaskControl, TaskManager};

const SSH_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const SSH_IO_TIMEOUT: Duration = Duration::from_secs(45);
const SSH_SESSION_ATTEMPTS: usize = 3;
const SSH_KEEPALIVE_INTERVAL: u32 = 30;
use tauri::Emitter;
use tauri::Manager;
use tauri::State;
use tauri::Window;

#[derive(Default)]
struct AppState {
    sessions: Mutex<HashMap<String, Arc<ManagedSession>>>,
    forwards: Mutex<HashMap<String, ForwardHandle>>,
    shells: Mutex<HashMap<String, ShellHandle>>,
    mcp_servers: Arc<Mutex<HashMap<String, ssh_mcp::Server>>>,
    mcp_listener: tokio::sync::OnceCell<ssh_mcp::Listener>,
    tasks: TaskManager,
}

struct ManagedSession {
    auth: AuthInfo,
}

#[derive(Clone, Debug, Deserialize)]
struct AuthInfo {
    host: String,
    port: u16,
    user: String,
    auth_type: String,
    password: Option<String>,
    private_key_path: Option<String>,
    certificate_path: Option<String>,
    expected_host_key: Option<String>,
    jump_host: Option<Box<AuthInfo>>,
}

struct ForwardHandle {
    stop: Arc<AtomicBool>,
    join: Option<JoinHandle<()>>,
    connection_id: String,
}

struct ShellHandle {
    session: Session,
    tx: std::sync::mpsc::Sender<ShellMessage>,
    stop: Arc<AtomicBool>,
    join: Option<JoinHandle<()>>,
}

#[derive(Debug, Deserialize)]
struct ConnectRequest {
    id: String,
    host: String,
    port: u16,
    user: String,
    auth_type: String,
    password: Option<String>,
    private_key_path: Option<String>,
    certificate_path: Option<String>,
    expected_host_key: Option<String>,
    jump_host: Option<Box<AuthInfo>>,
    skip_fingerprint_check: Option<bool>,
}

#[derive(Debug, Serialize)]
struct ConnectResponse {
    id: String,
    fingerprint: Option<String>,
    jump_fingerprint: bool,
    message: String,
}

#[derive(Debug, Deserialize)]
struct SftpListRequest {
    id: String,
    path: String,
}

#[derive(Debug, Deserialize)]
struct SftpUploadRequest {
    id: String,
    local_path: String,
    remote_path: String,
    task_id: Option<String>,
    #[serde(default)]
    conflict: TransferConflict,
}

#[derive(Debug, Deserialize)]
struct SftpUploadDirRequest {
    id: String,
    local_path: String,
    remote_path: String,
    task_id: Option<String>,
    #[serde(default)]
    conflict: TransferConflict,
}

#[derive(Debug, Deserialize)]
struct SftpDownloadRequest {
    id: String,
    remote_path: String,
    local_path: String,
    task_id: Option<String>,
    #[serde(default)]
    conflict: TransferConflict,
}

#[derive(Debug, Deserialize)]
struct SftpDeleteRequest {
    id: String,
    remote_path: String,
    task_id: Option<String>,
}

#[derive(Debug, Deserialize)]
struct TaskCancelRequest {
    task_id: String,
}

#[derive(Deserialize)]
struct TaskPauseRequest {
    task_id: String,
    paused: bool,
}

struct SftpTransfer<'a> {
    control: &'a SftpTaskControl,
    session: Option<&'a Session>,
    window: &'a Window,
    task_id: &'a str,
}

impl<'a> SftpTransfer<'a> {
    fn with_session(self, session: &'a Session) -> Self {
        Self { session: Some(session), ..self }
    }

    fn checkpoint(&self) -> Result<(), String> {
        self.control.checkpoint(
            || { let _ = self.window.emit("task-paused", self.task_id); },
            || {
                if let Some(session) = self.session {
                    session.keepalive_send().map_err(|err| error_with_log("Paused SFTP connection closed", err))?;
                }
                Ok(())
            },
        )
    }
}

#[derive(Debug, Deserialize)]
struct SftpMkdirRequest {
    id: String,
    remote_path: String,
}

#[derive(Debug, Deserialize)]
struct SftpRenameRequest {
    id: String,
    old_path: String,
    new_path: String,
}

#[derive(Debug, Deserialize)]
struct SftpDownloadDirRequest {
    id: String,
    remote_path: String,
    local_path: String,
    task_id: Option<String>,
    #[serde(default)]
    conflict: TransferConflict,
}

#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
enum TransferConflict {
    #[default]
    Skip,
    KeepBoth,
}

#[derive(Debug, Deserialize)]
struct SftpPermissionsRequest {
    id: String,
    path: String,
    mode: u32,
}

// Read remote file content
#[derive(Debug, Deserialize)]
struct SftpReadFileRequest {
    id: String,
    remote_path: String,
}

// Write remote file content
#[derive(Debug, Deserialize)]
struct SftpWriteFileRequest {
    id: String,
    remote_path: String,
    content: String,
    #[serde(default)]
    create_new: bool,
}

#[derive(Debug, Serialize)]
struct SftpItem {
    name: String,
    size: Option<u64>,
    mtime: Option<u64>,
    mode: Option<u32>,
    is_dir: bool,
}

#[derive(Debug, Deserialize)]
struct ShellOpenRequest {
    id: String,
    encoding: String,
    cols: u16,
    rows: u16,
    #[serde(default)]
    recovery: bool,
}

#[derive(Debug, Deserialize)]
struct ShellInputRequest {
    id: String,
    data: String,
}

#[derive(Debug, Deserialize)]
struct ShellEncodingRequest {
    id: String,
    encoding: String,
}

#[derive(Debug, Deserialize)]
struct ShellResizeRequest {
    id: String,
    cols: u16,
    rows: u16,
}

#[derive(Clone, Debug, Serialize)]
struct ShellOutput {
    id: String,
    data: String,
}

// Shell disconnected event
#[derive(Clone, Debug, Serialize)]
struct ShellDisconnected {
    id: String,
    reason: String,
    retryable: bool,
}

#[derive(Debug, Deserialize)]
struct UpdateDownloadRequest {
    version: String,
    task_id: Option<String>,
}

/// 更新包下载结果。
/// `launched=false` 表示包已下载好但无法自动安装（例如 zip / 未识别的类型），
/// 此时前端应提示用户并给出「打开所在文件夹」。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateInstallResult {
    path: String,
    file_name: String,
    launched: bool,
    message: String,
}

enum ShellMessage {
    Input(String),
    SetEncoding(String),
    Resize { cols: u16, rows: u16 },
    Close,
}

#[derive(Debug, Deserialize)]
struct StartForwardRequest {
    id: String,
    connection_id: String,
    local_port: u16,
    remote_host: String,
    remote_port: u16,
}

#[derive(Debug, Deserialize)]
struct StopForwardRequest {
    id: String,
}

#[derive(Debug, Serialize)]
struct ForwardResponse {
    id: String,
    status: String,
}

fn error_with_log(context: &str, err: impl std::fmt::Display) -> String {
    let msg = format!("{}: {}", context, err);
    eprintln!("[LightXTerm] {}", msg);
    msg
}

fn decode_output(bytes: &[u8], encoding: &str) -> Result<String, String> {
    let enc = encoding_rs::Encoding::for_label(encoding.as_bytes())
        .ok_or_else(|| error_with_log("Unsupported encoding", encoding))?;
    let (text, _, _) = enc.decode(bytes);
    Ok(text.into_owned())
}

fn decode_shell_output(decoder: &mut encoding_rs::Decoder, bytes: &[u8], last: bool) -> String {
    let capacity = decoder
        .max_utf8_buffer_length(bytes.len())
        .expect("shell reads are bounded by the read buffer");
    let mut text = String::with_capacity(capacity);
    let (result, read, _) = decoder.decode_to_string(bytes, &mut text, last);
    debug_assert!(matches!(result, encoding_rs::CoderResult::InputEmpty));
    debug_assert_eq!(read, bytes.len());
    text
}

fn stop_shell_handles(handles: Vec<ShellHandle>) {
    for mut handle in handles {
        let _ = handle.tx.send(ShellMessage::Close);
        handle.stop.store(true, Ordering::SeqCst);
        if let Some(join) = handle.join.take() {
            let _ = join.join();
        }
    }
}

fn register_transfer(
    state: &State<AppState>,
    task_id: &str,
    kind: &str,
    name: &str,
    stop: Arc<AtomicBool>,
) -> Result<(), String> {
    if task_id.is_empty() {
        return Ok(());
    }
    state
        .tasks
        .register(task_id, kind, name, stop)
        .map_err(|err| error_with_log("Failed to register task", err))
}

fn unregister_transfer(state: &AppState, task_id: &str) {
    state.tasks.unregister(task_id);
}

fn unregister_transfer_from_app(app_handle: &tauri::AppHandle, task_id: &str) {
    if task_id.is_empty() {
        return;
    }
    let state = app_handle.state::<AppState>();
    unregister_transfer(state.inner(), task_id);
}

fn session_auth(state: &State<AppState>, id: &str, context: &str) -> Result<AuthInfo, String> {
    let sessions = state
        .sessions
        .lock()
        .map_err(|err| error_with_log("Failed to lock sessions", err))?;
    sessions
        .get(id)
        .map(|managed| managed.auth.clone())
        .ok_or_else(|| error_with_log(context, "Connection does not exist"))
}

fn connect_tcp_with_timeout(host: &str, port: u16) -> Result<TcpStream, String> {
    let host = unbracketed_host(host);
    let addrs: Vec<_> = (host, port)
        .to_socket_addrs()
        .map_err(|err| error_with_log("Failed to resolve SSH host", err))?
        .collect();
    if addrs.is_empty() {
        return Err(error_with_log("Failed to resolve SSH host", "No address found"));
    }

    let mut last_error = String::new();
    for addr in addrs {
        match TcpStream::connect_timeout(&addr, SSH_CONNECT_TIMEOUT) {
            Ok(stream) => {
                let _ = stream.set_nodelay(true);
                let keepalive = socket2::TcpKeepalive::new()
                    .with_time(Duration::from_secs(30))
                    .with_interval(Duration::from_secs(10))
                    .with_retries(3);
                let _ = socket2::SockRef::from(&stream).set_tcp_keepalive(&keepalive);
                return Ok(stream);
            }
            Err(err) => {
                last_error = err.to_string();
            }
        }
    }

    Err(error_with_log("Failed to establish TCP connection", last_error))
}

fn unbracketed_host(host: &str) -> &str {
    host.strip_prefix('[').and_then(|value| value.strip_suffix(']')).unwrap_or(host)
}

fn is_retryable_session_error(err: &str) -> bool {
    let lower = err.to_lowercase();
    lower.contains("failed to establish tcp connection")
        || lower.contains("failed to resolve ssh host")
        || (lower.contains("ssh handshake failed")
            && (lower.contains("banner")
                || lower.contains("timed out")
                || lower.contains("timeout")
                || lower.contains("would block")
                || lower.contains("connection reset")
                || lower.contains("connection closed")
                || lower.contains("eof")
                || lower.contains("socket")))
}

fn shell_transport_error(context: &str, err: impl std::fmt::Display) -> String {
    let detail = err.to_string();
    let lower = detail.to_ascii_lowercase();
    if ["socket", "connection", "reset", "broken pipe", "timeout", "timed out", "transport read", "transport write"]
        .iter().any(|pattern| lower.contains(pattern))
    {
        format!("connection_disconnected: {detail}")
    } else {
        error_with_log(context, detail)
    }
}

fn retry_delay(attempt: usize) -> Duration {
    Duration::from_millis(350 * attempt as u64)
}

fn open_ssh_transport(host: &str, port: u16, jump: Option<&AuthInfo>) -> Result<Session, String> {
    if host.is_empty() {
        return Err(error_with_log("Missing connection parameters", "Host is empty"));
    }
    if port == 0 {
        return Err(error_with_log("Invalid port", port));
    }
    let stream = match jump {
        Some(jump) => open_jump_stream(jump, host, port)?,
        None => connect_tcp_with_timeout(host, port)?,
    };
    stream
        .set_read_timeout(Some(SSH_IO_TIMEOUT))
        .map_err(|err| error_with_log("Failed to set read timeout", err))?;
    stream
        .set_write_timeout(Some(SSH_IO_TIMEOUT))
        .map_err(|err| error_with_log("Failed to set write timeout", err))?;

    let mut session = Session::new().map_err(|err| error_with_log("Failed to create SSH session", err))?;
    session.set_timeout(SSH_IO_TIMEOUT.as_millis() as u32);
    session.set_tcp_stream(stream);
    session.handshake().map_err(|err| {
        let detail = err.to_string();
        if detail.to_lowercase().contains("banner") {
            error_with_log(
                "SSH handshake failed",
                format!(
                    "{}; no SSH server banner received. Please verify the port is an SSH service and the network is reachable",
                    detail
                ),
            )
        } else {
            error_with_log("SSH handshake failed", err)
        }
    })?;
    Ok(session)
}

fn open_jump_stream(jump: &AuthInfo, host: &str, port: u16) -> Result<TcpStream, String> {
    if jump.jump_host.is_some() || jump.expected_host_key.is_none() {
        return Err("ssh_jump_invalid".into());
    }
    let gateway = create_session_once(jump).map_err(|err| format!("ssh_jump:{err}"))?;
    let channel = gateway.channel_direct_tcpip(unbracketed_host(host), port, None)
        .map_err(|err| error_with_log("Failed to open SSH jump channel", err))?;

    // libssh2 consumes a socket. Bridge the inner SSH stream to the gateway channel.
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|err| error_with_log("Failed to create SSH jump relay", err))?;
    let address = listener.local_addr().map_err(|err| error_with_log("Failed to read SSH jump relay address", err))?;
    let stream = TcpStream::connect(address).map_err(|err| error_with_log("Failed to connect to SSH jump relay", err))?;
    let (local, peer) = listener.accept()
        .map_err(|err| error_with_log("Failed to accept SSH jump stream", err))?;
    if stream.local_addr().ok() != Some(peer) {
        return Err("Unexpected SSH jump relay peer".into());
    }
    thread::spawn(move || {
        if let Err(err) = relay_ssh_channel(&gateway, channel, local, None) {
            eprintln!("[LightXTerm] SSH jump relay closed: {}", err);
        }
    });
    Ok(stream)
}

fn read_host_key(session: &Session) -> Result<String, String> {
    session.host_key().map(|key| hex::encode(key.0))
        .ok_or_else(|| "ssh_host_key_unavailable".to_string())
}

fn create_session_once(auth: &AuthInfo) -> Result<Session, String> {
    if auth.user.is_empty() {
        return Err(error_with_log("Missing connection parameters", "User is empty"));
    }
    let session = open_ssh_transport(&auth.host, auth.port, auth.jump_host.as_deref())?;
    if let Some(expected) = &auth.expected_host_key {
        if read_host_key(&session)? != *expected {
            return Err("ssh_host_key_changed".to_string());
        }
    }
    match auth.auth_type.as_str() {
        "password" => {
            let password = auth.password.as_deref()
                .ok_or_else(|| error_with_log("Password authentication failed", "Missing password"))?;
            session
                .userauth_password(&auth.user, password)
                .map_err(|err| error_with_log("Password authentication failed", err))?;
        }
        "cert" => ssh_auth::authenticate(&session, auth)?,
        other => return Err(error_with_log("Unsupported authentication type", other)),
    }

    if !session.authenticated() {
        return Err(error_with_log("SSH authentication failed", "Server rejected authentication"));
    }

    session.set_keepalive(true, SSH_KEEPALIVE_INTERVAL);

    Ok(session)
}

fn create_session(auth: &AuthInfo) -> Result<Session, String> {
    retry_ssh_operation(|| create_session_once(auth))
}

fn retry_ssh_operation<T>(mut attempt_connection: impl FnMut() -> Result<T, String>) -> Result<T, String> {
    let mut last_error = String::new();
    for attempt in 1..=SSH_SESSION_ATTEMPTS {
        match attempt_connection() {
            Ok(session) => return Ok(session),
            Err(err) => {
                let retryable = is_retryable_session_error(&err);
                last_error = err;
                if !retryable || attempt == SSH_SESSION_ATTEMPTS {
                    break;
                }
                eprintln!(
                    "[LightXTerm] SSH connection attempt {}/{} failed, retrying: {}",
                    attempt, SSH_SESSION_ATTEMPTS, last_error
                );
                thread::sleep(retry_delay(attempt));
            }
        }
    }

    if is_retryable_session_error(&last_error) && SSH_SESSION_ATTEMPTS > 1 {
        Err(error_with_log(
            "SSH connection failed after retries",
            format!("{} ({} attempts)", last_error, SSH_SESSION_ATTEMPTS),
        ))
    } else {
        Err(last_error)
    }
}

fn send_due_keepalive(session: &Session, next: &mut Instant) -> Result<(), String> {
    let now = Instant::now();
    if now >= *next {
        // libssh2 requires non-blocking callers to send keepalives explicitly.
        let seconds = session
            .keepalive_send()
            .map_err(|err| format!("connection_disconnected: SSH keepalive failed: {}", err))?;
        *next = now + Duration::from_secs(u64::from(seconds.max(1)));
    }
    Ok(())
}

fn forward_connection_handler(
    stop: Arc<AtomicBool>,
    auth: AuthInfo,
    local: TcpStream,
    remote_host: String,
    remote_port: u16,
) -> JoinHandle<()> {
    thread::spawn(move || {
        let result = (|| -> Result<(), String> {
            if stop.load(Ordering::SeqCst) {
                return Ok(());
            }
            let session = create_session(&auth)?;
            if stop.load(Ordering::SeqCst) {
                return Ok(());
            }
            let channel = session
                .channel_direct_tcpip(&remote_host, remote_port, None)
                .map_err(|err| error_with_log("Failed to create forwarding channel", err))?;
            relay_ssh_channel(&session, channel, local, Some(&stop))
        })();
        if let Err(err) = result {
            eprintln!("[LightXTerm] Forward connection handling failed: {}", err);
        }
    })
}

fn relay_ssh_channel(
    session: &Session,
    mut channel: ssh2::Channel,
    mut local: TcpStream,
    stop: Option<&AtomicBool>,
) -> Result<(), String> {
    // Switch to non-blocking mode for data transfer
    session.set_blocking(false);
    local
        .set_nonblocking(true)
        .map_err(|err| error_with_log("Failed to set local stream non-blocking", err))?;

    let mut local_buf: Vec<u8> = Vec::new();
    let mut remote_buf: Vec<u8> = Vec::new();
    let mut temp = [0u8; 8192];
    let mut next_keepalive = Instant::now();

    loop {
        if stop.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
            break;
        }
        send_due_keepalive(session, &mut next_keepalive)?;

        let mut progressed = false;

        // Read local data
        if local_buf.is_empty() {
            match local.read(&mut temp) {
                Ok(0) => break, // Connection closed
                Ok(n) => {
                    local_buf.extend_from_slice(&temp[..n]);
                    progressed = true;
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
                Err(_) => break,
            }
        }

        // Read remote data
        if remote_buf.is_empty() {
            match channel.read(&mut temp) {
                Ok(0) => {
                    if channel.eof() {
                        break;
                    }
                }
                Ok(n) => {
                    remote_buf.extend_from_slice(&temp[..n]);
                    progressed = true;
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
                Err(_) => break,
            }
        }

        // Write remote data
        if !local_buf.is_empty() {
            match channel.write(&local_buf) {
                Ok(n) => {
                    local_buf.drain(..n);
                    progressed = true;
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
                Err(_) => break,
            }
        }

        // Write local data
        if !remote_buf.is_empty() {
            match local.write(&remote_buf) {
                Ok(n) => {
                    remote_buf.drain(..n);
                    progressed = true;
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
                Err(_) => break,
            }
        }

        if !progressed {
            thread::sleep(Duration::from_millis(5));
        }
    }

    let _ = channel.close();
    let _ = channel.wait_close();
    Ok(())
}

fn start_forward_thread(
    stop: Arc<AtomicBool>,
    auth: AuthInfo,
    listener: TcpListener,
    local_port: u16,
    remote_host: String,
    remote_port: u16,
) -> JoinHandle<()> {
    thread::spawn(move || {
        let mut clients: Vec<(JoinHandle<()>, TcpStream)> = Vec::new();
        if let Err(err) = (|| -> Result<(), String> {
            println!(
                "[LightXTerm] Port forwarding started: 127.0.0.1:{} -> {}:{}",
                local_port, remote_host, remote_port
            );

            loop {
                clients.retain(|(worker, _)| !worker.is_finished());
                if stop.load(Ordering::SeqCst) {
                    println!("[LightXTerm] Port forwarding stopped: {}", local_port);
                    break;
                }
                match listener.accept() {
                    Ok((local_stream, addr)) => {
                        println!(
                            "[LightXTerm] New connection: {} -> {}:{}",
                            addr, remote_host, remote_port
                        );
                        let socket = match local_stream.try_clone() {
                            Ok(socket) => socket,
                            Err(err) => {
                                eprintln!("[LightXTerm] Failed to track forwarded socket: {}", err);
                                continue;
                            }
                        };
                        let worker = forward_connection_handler(
                            stop.clone(),
                            auth.clone(),
                            local_stream,
                            remote_host.clone(),
                            remote_port,
                        );
                        clients.push((worker, socket));
                    }
                    Err(err) if matches!(err.kind(), std::io::ErrorKind::Interrupted | std::io::ErrorKind::ConnectionAborted) => {}
                    Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(50));
                    }
                    Err(err) => {
                        return Err(error_with_log("Failed to accept local connection", err));
                    }
                }
            }
            Ok(())
        })() {
            eprintln!("[LightXTerm] Port forwarding thread exited: {}", err);
        }
        stop.store(true, Ordering::SeqCst);
        for (_, socket) in clients {
            let _ = socket.shutdown(Shutdown::Both);
        }
    })
}

fn stop_forward_handles(handles: Vec<ForwardHandle>) {
    for handle in &handles {
        handle.stop.store(true, Ordering::SeqCst);
    }
    for mut handle in handles {
        if let Some(join) = handle.join.take() {
            let _ = join.join();
        }
    }
}

fn ensure_file_exists(path: &Path) -> Result<(), String> {
    if !path.exists() {
        return Err(error_with_log("File does not exist", path.display()));
    }
    if !path.is_file() {
        return Err(error_with_log("Path is not a file", path.display()));
    }
    Ok(())
}

fn start_shell_thread(
    app_handle: tauri::AppHandle,
    window_label: String,
    stop: Arc<AtomicBool>,
    session: Session,
    mut channel: ssh2::Channel,
    request: ShellOpenRequest,
) -> (JoinHandle<()>, std::sync::mpsc::Sender<ShellMessage>) {
    let ShellOpenRequest { id: shell_id, encoding, cols, rows, .. } = request;
    let (tx, rx) = std::sync::mpsc::channel::<ShellMessage>();
    let join = thread::spawn(move || {
        let emit_output = |data: String| {
            if data.is_empty() {
                return;
            }
            let payload = ShellOutput { id: shell_id.clone(), data };
            if let Err(err) = app_handle.emit_to(&window_label, "shell_output", payload) {
                eprintln!("[LightXTerm] Failed to emit terminal output: {}", err);
            }
        };
        let result = (|| -> Result<(), String> {
            let find_encoding = |label: &str| {
                encoding_rs::Encoding::for_label(label.as_bytes())
                    .ok_or_else(|| error_with_log("Unsupported encoding", label))
            };
            let mut current_encoding = find_encoding(&encoding)?;
            let mut decoder = current_encoding.new_decoder();
            let mut pty_size = (cols, rows);
            let mut buffer = [0u8; 8192];
            let mut next_keepalive = Instant::now();

            loop {
                if stop.load(Ordering::SeqCst) {
                    break;
                }
                send_due_keepalive(&session, &mut next_keepalive)?;

                let mut progressed = false;
                while let Ok(message) = rx.try_recv() {
                    match message {
                        ShellMessage::Input(data) => {
                            let (bytes, _, _) = current_encoding.encode(&data);
                            channel
                                .write_all(&bytes)
                                .map_err(|err| shell_transport_error("Failed to write terminal input", err))?;
                            progressed = true;
                        }
                        ShellMessage::SetEncoding(value) => {
                            let next_encoding = find_encoding(&value)?;
                            if next_encoding != current_encoding {
                                emit_output(decode_shell_output(&mut decoder, &[], true));
                                current_encoding = next_encoding;
                                decoder = current_encoding.new_decoder();
                            }
                            progressed = true;
                        }
                        ShellMessage::Resize { cols, rows } => {
                            if pty_size == (cols, rows) {
                                continue;
                            }
                            channel
                                .request_pty_size(cols as u32, rows as u32, None, None)
                                .map_err(|err| shell_transport_error("Failed to resize terminal", err))?;
                            pty_size = (cols, rows);
                            progressed = true;
                        }
                        ShellMessage::Close => {
                            stop.store(true, Ordering::SeqCst);
                        }
                    }
                }

                match channel.read(&mut buffer) {
                    Ok(0) => {
                        if channel.eof() {
                            emit_output(decode_shell_output(&mut decoder, &[], true));
                            return Err("connection_disconnected_server_closed".to_string());
                        }
                    }
                    Ok(n) => {
                        emit_output(decode_shell_output(&mut decoder, &buffer[..n], false));
                        progressed = true;
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {}
                    Err(err) => return Err(shell_transport_error("Failed to read terminal output", err)),
                }

                if !progressed {
                    thread::sleep(Duration::from_millis(8));
                }
            }

            let _ = channel.close();
            let _ = channel.wait_close();
            Ok(())
        })();

        let Err(reason) = result else { return };
        let state = app_handle.state::<AppState>();
        match end_ssh_session(state.inner(), &shell_id, Some(&stop)) {
            Ok(true) => {
                eprintln!("[LightXTerm] Terminal disconnected: {}", reason);
                let _ = app_handle.emit_to(
                    &window_label,
                    "shell_disconnected",
                    ShellDisconnected { id: shell_id, retryable: reason.starts_with("connection_disconnected:"), reason },
                );
            }
            Ok(false) => {}
            Err(err) => eprintln!("[LightXTerm] Failed to clean up disconnected terminal: {}", err),
        }
    });
    (join, tx)
}

#[tauri::command]
async fn connect_ssh(state: State<'_, AppState>, payload: ConnectRequest) -> Result<ConnectResponse, String> {
    let authenticate_target = payload.skip_fingerprint_check.unwrap_or(false) && payload.expected_host_key.is_some();
    let auth = AuthInfo {
        host: payload.host,
        port: payload.port,
        user: payload.user,
        auth_type: payload.auth_type,
        password: payload.password,
        private_key_path: payload.private_key_path,
        certificate_path: payload.certificate_path,
        expected_host_key: payload.expected_host_key,
        jump_host: payload.jump_host,
    };
    if auth.jump_host.as_ref().is_some_and(|jump| jump.jump_host.is_some()) {
        return Err("ssh_jump_invalid".into());
    }
    let jump_fingerprint = auth.jump_host.as_ref().is_some_and(|jump| jump.expected_host_key.is_none());
    if jump_fingerprint || !authenticate_target {
        let fingerprint = tauri::async_runtime::spawn_blocking(move || {
            let endpoint = if jump_fingerprint { auth.jump_host.as_deref().unwrap() } else { &auth };
            retry_ssh_operation(|| {
                open_ssh_transport(&endpoint.host, endpoint.port, endpoint.jump_host.as_deref())
                    .and_then(|session| read_host_key(&session))
            })
        })
        .await
        .map_err(|err| error_with_log("SSH connection task failed", err))??;
        return Ok(ConnectResponse {
            id: payload.id,
            fingerprint: Some(fingerprint),
            jump_fingerprint,
            message: "Host key confirmation required".into(),
        });
    }
    let mut sessions = state
        .sessions
        .lock()
        .map_err(|err| error_with_log("Failed to lock sessions", err))?;
    if sessions.contains_key(&payload.id) {
        return Err(error_with_log("SSH connection failed", "Connection already exists"));
    }
    sessions.insert(payload.id.clone(), Arc::new(ManagedSession { auth }));

    Ok(ConnectResponse {
        id: payload.id,
        fingerprint: None,
        jump_fingerprint: false,
        message: "Connected".into(),
    })
}

fn end_ssh_session(
    state: &AppState,
    id: &str,
    failed_shell: Option<&Arc<AtomicBool>>,
) -> Result<bool, String> {
    let mut sessions = state
        .sessions
        .lock()
        .map_err(|err| error_with_log("Failed to lock sessions", err))?;
    let mut shells = state
        .shells
        .lock()
        .map_err(|err| error_with_log("Failed to lock terminals", err))?;
    if let Some(stop) = failed_shell {
        // A manual disconnect may already have removed this shell.
        if !shells.get(id).is_some_and(|handle| Arc::ptr_eq(stop, &handle.stop)) {
            return Ok(false);
        }
    }
    ssh_mcp::detach_connection(state, id)?;
    sessions.remove(id);
    let shell = shells.remove(id);
    if let Some(handle) = &shell {
        handle.stop.store(true, Ordering::SeqCst);
    }
    drop(shells);

    let mut forwards = state
        .forwards
        .lock()
        .map_err(|err| error_with_log("Failed to lock forwards", err))?;
    let forward_ids: Vec<String> = forwards
        .iter()
        .filter(|(_, handle)| handle.connection_id == id)
        .map(|(forward_id, _)| forward_id.clone())
        .collect();
    let handles: Vec<ForwardHandle> = forward_ids
        .into_iter()
        .filter_map(|forward_id| forwards.remove(&forward_id))
        .collect();
    stop_forward_handles(handles);
    drop(forwards);
    drop(sessions);

    // On unexpected exit this is running on the shell thread itself.
    if failed_shell.is_none() {
        if let Some(handle) = shell {
            stop_shell_handles(vec![handle]);
        }
    }
    Ok(true)
}

#[tauri::command]
fn disconnect_ssh(state: State<AppState>, id: String, mcp_tab_id: Option<String>) -> Result<(), String> {
    let ended = end_ssh_session(state.inner(), &id, None);
    if let Some(tab_id) = mcp_tab_id {
        ssh_mcp::stop_server(&state, &tab_id)?;
    }
    ended.map(|_| ())
}

#[tauri::command]
async fn classify_local_uploads(paths: Vec<String>) -> Result<Vec<LocalUpload>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        paths.into_iter().filter_map(|path| {
            let local = Path::new(&path);
            if !local.is_absolute() || local.file_name().is_none() {
                return None;
            }
            let metadata = fs::metadata(local).ok()?;
            (metadata.is_file() || metadata.is_dir()).then(|| LocalUpload { path, directory: metadata.is_dir() })
        }).collect()
    })
    .await
    .map_err(|err| error_with_log("Failed to inspect dropped files", err))
}

#[derive(Serialize)]
struct LocalUpload {
    path: String,
    directory: bool,
}

#[tauri::command]
async fn sftp_list(state: State<'_, AppState>, payload: SftpListRequest) -> Result<Vec<SftpItem>, String> {
    let auth = session_auth(&state, &payload.id, "SFTP access failed")?;
    let path = payload.path;
    tauri::async_runtime::spawn_blocking(move || {
        let session = create_session(&auth)?;
        let sftp = session
            .sftp()
            .map_err(|err| error_with_log("Failed to create SFTP session", err))?;
        let entries = sftp
            .readdir(Path::new(&path))
            .map_err(|err| error_with_log("Failed to read directory", err))?;
        let mut items = Vec::new();
        for (path, stat) in entries {
            let name = path
                .file_name()
                .and_then(|v| v.to_str())
                .unwrap_or("")
                .to_string();
            if name.is_empty() {
                continue;
            }
            let is_dir = stat
                .perm
                .map(|perm| perm & 0o170000 == 0o040000)
                .unwrap_or(false);
            items.push(SftpItem {
                name,
                size: stat.size,
                mtime: stat.mtime.map(|v| v as u64),
                mode: stat.perm,
                is_dir,
            });
        }
        Ok(items)
    })
    .await
    .map_err(|err| error_with_log("SFTP access failed", err))?
}

#[tauri::command]
fn sftp_upload(
    state: State<AppState>,
    window: Window,
    payload: SftpUploadRequest,
) -> Result<(), String> {
    let local_path = PathBuf::from(&payload.local_path);
    ensure_file_exists(&local_path)?;

    // Get file size and file name
    let total_size = fs::metadata(&local_path)
        .map_err(|err| error_with_log("Failed to get file information", err))?.len();
    let file_name = local_path.file_name().and_then(|name| name.to_str()).unwrap_or("file").to_string();
    let auth = session_auth(&state, &payload.id, "SFTP upload failed")?;
    let remote_path = payload.remote_path;
    let task_id = payload.task_id.unwrap_or_default();
    let control = Arc::new(SftpTaskControl::default());
    state.tasks.register_sftp(&task_id, control.clone())?;
    let app_handle = window.app_handle().clone();

    thread::spawn(move || {
        let result = (|| -> Result<(), String> {
            let transfer = SftpTransfer { control: &control, session: None, window: &window, task_id: &task_id };
            transfer.checkpoint()?;
            let session = create_session(&auth)?;
            let transfer = transfer.with_session(&session);
            let sftp = session.sftp()
                .map_err(|err| error_with_log("Failed to create SFTP session", err))?;
            let mut transferred = 0;
            let mut last_percent = 0;
            let uploaded = upload_local_file(&sftp, &local_path, Path::new(&remote_path), payload.conflict, &transfer, |count| {
                transferred += count;
                report_upload(&window, &task_id, &file_name, transferred, total_size, &mut last_percent);
            })?;
            emit_transfer_complete(&window, &task_id, "upload", &file_name, if uploaded { transferred } else { 0 }, u64::from(!uploaded));
            Ok(())
        })();

        unregister_transfer_from_app(&app_handle, &task_id);
        if let Err(err) = result {
            emit_task_error(&window, &task_id, "upload", &file_name, &err);
        }
    });

    Ok(())
}

// ===== 递归上传整个本地目录 =====

/// 递归统计本地目录的总字节数（用于进度百分比）。
/// 只统计常规文件；符号链接一律不计（避免统计阶段就绕进环里）。
fn local_dir_total_bytes(path: &Path, checkpoint: &impl Fn() -> Result<(), String>) -> Result<u64, String> {
    let mut total = 0u64;
    let Ok(entries) = fs::read_dir(path) else {
        return Ok(0);
    };
    for entry in entries.flatten() {
        checkpoint()?;
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir() {
            total += local_dir_total_bytes(&entry.path(), checkpoint)?;
        } else if file_type.is_file() {
            total += entry.metadata().map(|meta| meta.len()).unwrap_or(0);
        }
    }
    Ok(total)
}

/// 远端目录不存在才创建。重复上传时目录已存在，不能因此报错。
fn remote_entry(sftp: &ssh2::Sftp, path: &Path) -> Result<Option<ssh2::FileStat>, String> {
    remote_entry_checked(sftp, path, &|| Ok(()))
}

fn remote_entry_checked(
    sftp: &ssh2::Sftp,
    path: &Path,
    checkpoint: &dyn Fn() -> Result<(), String>,
) -> Result<Option<ssh2::FileStat>, String> {
    poll_ssh(checkpoint, "Failed to inspect remote destination", || match sftp.lstat(path) {
        Ok(stat) => Ok(Some(stat)),
        Err(err) if matches!(err.code(), ssh2::ErrorCode::SFTP(2 | 10)) => Ok(None),
        Err(err) => Err(err),
    })
}

// The terminal's connection uses non-blocking SSH I/O across all of its channels.
fn poll_ssh<T, E: Into<std::io::Error>>(
    checkpoint: &dyn Fn() -> Result<(), String>,
    action: &str,
    mut operation: impl FnMut() -> Result<T, E>,
) -> Result<T, String> {
    let started = Instant::now();
    loop {
        checkpoint()?;
        match operation() {
            Ok(value) => return Ok(value),
            Err(error) => {
                let error = error.into();
                if error.kind() != std::io::ErrorKind::WouldBlock {
                    return Err(error_with_log(action, error));
                }
                if started.elapsed() >= SSH_IO_TIMEOUT {
                    return Err(error_with_log(action, "SSH I/O timed out"));
                }
                thread::sleep(Duration::from_millis(8));
            }
        }
    }
}

fn close_sftp_file<T>(file: &mut ssh2::File, result: Result<T, String>) -> Result<T, String> {
    let closed = poll_ssh(&|| Ok(()), "Failed to close remote file", || file.close());
    result.and_then(|value| closed.map(|()| value))
}

fn ensure_remote_dir(sftp: &ssh2::Sftp, remote_dir: &Path) -> Result<(), String> {
    match remote_entry(sftp, remote_dir)? {
        Some(stat) if stat.is_dir() => Ok(()),
        Some(_) => Err("Remote destination is not a directory".into()),
        None => sftp.mkdir(remote_dir, 0o755)
            .map_err(|err| error_with_log("Failed to create remote folder", err)),
    }
}

enum PublishError {
    Exists,
    Other(String),
}

fn publish_transfer(
    path: &Path,
    conflict: TransferConflict,
    checkpoint: impl Fn() -> Result<(), String>,
    mut publish: impl FnMut(&Path) -> Result<(), PublishError>,
) -> Result<bool, String> {
    for copy in 1..=1000 {
        checkpoint()?;
        let candidate = if copy == 1 {
            path.to_owned()
        } else {
            let stem = path.file_stem().ok_or("Transfer destination has no file name")?;
            let mut name = stem.to_os_string();
            name.push(format!(" ({copy})"));
            if let Some(extension) = path.extension() {
                name.push(".");
                name.push(extension);
            }
            path.with_file_name(name)
        };
        match publish(&candidate) {
            Ok(()) => return Ok(true),
            Err(PublishError::Exists) if matches!(conflict, TransferConflict::Skip) => return Ok(false),
            Err(PublishError::Exists) => continue,
            Err(PublishError::Other(error)) => return Err(error),
        }
    }
    Err("No available file name for the additional copy".into())
}

fn upload_local_file(
    sftp: &ssh2::Sftp,
    local_path: &Path,
    remote_path: &Path,
    conflict: TransferConflict,
    transfer: &SftpTransfer<'_>,
    progress: impl FnMut(u64),
) -> Result<bool, String> {
    transfer.checkpoint()?;
    if matches!(conflict, TransferConflict::Skip) && remote_entry(sftp, remote_path)?.is_some() {
        return Ok(false);
    }
    let local_file = fs::File::open(local_path)
        .map_err(|err| error_with_log("Failed to open local file", err))?;
    upload_file_contents(sftp, local_file, remote_path, conflict, || transfer.checkpoint(), progress)
}

fn upload_file_contents(
    sftp: &ssh2::Sftp,
    mut source: impl Read,
    remote_path: &Path,
    conflict: TransferConflict,
    checkpoint: impl Fn() -> Result<(), String>,
    mut progress: impl FnMut(u64),
) -> Result<bool, String> {
    checkpoint()?;
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    let hash = hex::encode(Sha256::digest(format!("{remote_path:?}:{stamp}:{}", std::process::id())));
    let staged = remote_path.with_file_name(format!(".lightxterm-{}.upload", &hash[..32]));
    let mut remote_file = poll_ssh(&checkpoint, "Failed to create temporary remote upload", || {
        sftp.open_mode(&staged, ssh2::OpenFlags::WRITE | ssh2::OpenFlags::EXCLUSIVE, 0o644, ssh2::OpenType::File)
    })?;
    let written = (|| -> Result<(), String> {
        let mut buffer = [0u8; 65536];
        loop {
            checkpoint()?;
            let count = source.read(&mut buffer)
                .map_err(|err| error_with_log("Failed to read local file", err))?;
            if count == 0 { break; }
            let mut pending = &buffer[..count];
            while !pending.is_empty() {
                let written = poll_ssh(&checkpoint, "Failed to write remote file", || remote_file.write(pending))?;
                if written == 0 {
                    return Err("Failed to write remote file: no bytes written".into());
                }
                pending = &pending[written..];
                progress(written as u64);
            }
        }
        Ok(())
    })();
    let written = close_sftp_file(&mut remote_file, written);
    drop(remote_file);

    let result = written.and_then(|_| publish_transfer(remote_path, conflict, &checkpoint, |candidate| {
        if remote_entry_checked(sftp, candidate, &checkpoint).map_err(PublishError::Other)?.is_some() {
            return Err(PublishError::Exists);
        }
        match poll_ssh(&checkpoint, "Failed to publish remote upload", || {
            sftp.rename(&staged, candidate, Some(ssh2::RenameFlags::empty()))
        }) {
            Ok(()) => Ok(()),
            Err(_) if remote_entry_checked(sftp, candidate, &checkpoint).is_ok_and(|entry| entry.is_some()) => Err(PublishError::Exists),
            Err(err) => Err(PublishError::Other(err)),
        }
    }));
    if !matches!(result, Ok(true)) {
        let _ = poll_ssh(&|| Ok(()), "Failed to remove temporary remote upload", || sftp.unlink(&staged));
    }
    result
}

fn report_upload(window: &Window, task_id: &str, name: &str, transferred: u64, total: u64, last_percent: &mut u8) {
    let percent = if total > 0 { ((u128::from(transferred) * 100 / u128::from(total)).min(99)) as u8 } else { 0 };
    if percent != *last_percent {
        *last_percent = percent;
        emit_task_progress(window, task_id, "upload", name, transferred, total, percent, "uploading");
    }
}

#[derive(Default)]
struct TransferTotals {
    bytes: u64,
    skipped: u64,
}


#[allow(clippy::too_many_arguments)]
fn sftp_upload_dir_recursive(
    sftp: &ssh2::Sftp,
    local_dir: &Path,
    remote_dir: &Path,
    task_name: &str,
    totals: &mut TransferTotals,
    total_bytes: u64,
    last_percent: &mut u8,
    conflict: TransferConflict,
    transfer: &SftpTransfer<'_>,
) -> Result<(), String> {
    transfer.checkpoint()?;
    ensure_remote_dir(sftp, remote_dir)?;

    let entries = fs::read_dir(local_dir)
        .map_err(|err| error_with_log("Failed to read local folder", err))?;

    for entry in entries {
        transfer.checkpoint()?;
        let entry = entry.map_err(|err| error_with_log("Failed to read local folder", err))?;
        let file_type = entry
            .file_type()
            .map_err(|err| error_with_log("Failed to inspect local folder entry", err))?;
        let local_path = entry.path();
        let remote_path = remote_dir.join(entry.file_name());

        if file_type.is_dir() {
            sftp_upload_dir_recursive(
                sftp,
                &local_path,
                &remote_path,
                task_name,
                totals,
                total_bytes,
                last_percent,
                conflict,
                transfer,
            )?;
        } else if file_type.is_file() {
            let before = totals.bytes;
            let uploaded = upload_local_file(sftp, &local_path, &remote_path, conflict, transfer, |count| {
                totals.bytes += count;
                report_upload(transfer.window, transfer.task_id, task_name, totals.bytes, total_bytes, last_percent);
            })?;
            if !uploaded {
                totals.bytes = before;
                totals.skipped += 1;
            }
        }
        // 符号链接等其它类型跳过：跟随链接可能形成环
    }

    Ok(())
}

/// 上传整个本地目录到远端。同名目录合并，文件按任务的同名策略处理。
#[tauri::command]
fn sftp_upload_dir(
    state: State<AppState>,
    window: Window,
    payload: SftpUploadDirRequest,
) -> Result<(), String> {
    let local_root = PathBuf::from(&payload.local_path);
    let meta = std::fs::metadata(&local_root)
        .map_err(|err| error_with_log("Failed to get folder information", err))?;
    if !meta.is_dir() {
        return Err(error_with_log(
            "SFTP upload folder failed",
            "Local path is not a folder",
        ));
    }

    let folder_name = local_root
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("folder")
        .to_string();

    let auth = session_auth(&state, &payload.id, "SFTP upload folder failed")?;
    let remote_root = payload.remote_path.clone();
    let task_id = payload.task_id.unwrap_or_default();
    let control = Arc::new(SftpTaskControl::default());
    state.tasks.register_sftp(&task_id, control.clone())?;
    let app_handle = window.app_handle().clone();

    thread::spawn(move || {
        let result = (|| -> Result<(), String> {
            let transfer = SftpTransfer { control: &control, session: None, window: &window, task_id: &task_id };
            transfer.checkpoint()?;
            let session = create_session(&auth)?;
            let transfer = transfer.with_session(&session);
            let sftp = session
                .sftp()
                .map_err(|err| error_with_log("Failed to create SFTP session", err))?;

            let total_bytes = local_dir_total_bytes(&local_root, &|| transfer.checkpoint())?;
            let mut totals = TransferTotals::default();
            let mut last_percent = 0u8;

            sftp_upload_dir_recursive(
                &sftp,
                &local_root,
                Path::new(&remote_root),
                &folder_name,
                &mut totals,
                total_bytes,
                &mut last_percent,
                payload.conflict,
                &transfer,
            )?;

            emit_transfer_complete(&window, &task_id, "upload", &folder_name, totals.bytes, totals.skipped);
            Ok(())
        })();

        unregister_transfer_from_app(&app_handle, &task_id);
        if let Err(err) = result {
            emit_task_error(&window, &task_id, "upload", &folder_name, &err);
        }
    });

    Ok(())
}

fn download_temp_path(
    final_path: &Path,
    auth: &AuthInfo,
    remote_path: &Path,
    size: Option<u64>,
    modified: Option<u64>,
) -> PathBuf {
    let identity = json!([
        auth.host, auth.port, auth.user, remote_path.to_string_lossy(),
        final_path.file_name().map(|name| name.to_string_lossy()), size, modified,
    ]);
    let digest = hex::encode(Sha256::digest(identity.to_string().as_bytes()));
    final_path.with_file_name(format!(".lightxterm-{}.download", &digest[..32]))
}

fn open_resumable_download_file(
    temp_path: &Path,
    expected_size: Option<u64>,
    modified: Option<u64>,
) -> Result<(fs::File, u64), String> {
    let existing_size = match fs::symlink_metadata(temp_path) {
        Ok(metadata) if metadata.is_file() => metadata.len(),
        Ok(_) => return Err("Download temporary path is not a regular file".to_string()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => 0,
        Err(err) => return Err(error_with_log("Failed to inspect temporary download file", err)),
    };
    let resume_offset = if modified.is_some() && expected_size.is_some_and(|size| existing_size <= size) {
        existing_size
    } else {
        0
    };
    let file = fs::OpenOptions::new()
        .create(true)
        .append(resume_offset > 0)
        .write(true)
        .truncate(resume_offset == 0)
        .open(temp_path)
        .map_err(|err| error_with_log("Failed to open local download file", err))?;
    Ok((file, resume_offset))
}

fn local_entry_exists(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(error_with_log("Failed to inspect local destination", err)),
    }
}

#[cfg(windows)]
fn publish_local_file(temp_path: &Path, final_path: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;
    let source_path = fs::canonicalize(temp_path)?;
    let name = final_path.file_name().ok_or(std::io::ErrorKind::InvalidInput)?;
    let destination_path = source_path.with_file_name(name);
    let source: Vec<_> = source_path.as_os_str().encode_wide().chain([0]).collect();
    let destination: Vec<_> = destination_path.as_os_str().encode_wide().chain([0]).collect();
    // Flags 0 preserves an existing destination even when it appears during the transfer.
    if unsafe { MoveFileExW(source.as_ptr(), destination.as_ptr(), 0) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn publish_local_file(temp_path: &Path, final_path: &Path) -> std::io::Result<()> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let source = CString::new(temp_path.as_os_str().as_bytes())?;
    let destination = CString::new(final_path.as_os_str().as_bytes())?;
    #[cfg(target_os = "linux")]
    let renamed = unsafe {
        libc::syscall(libc::SYS_renameat2, libc::AT_FDCWD, source.as_ptr(),
            libc::AT_FDCWD, destination.as_ptr(), libc::RENAME_NOREPLACE) == 0
    };
    #[cfg(target_os = "macos")]
    let renamed = unsafe { libc::renamex_np(source.as_ptr(), destination.as_ptr(), libc::RENAME_EXCL) == 0 };
    if renamed {
        return Ok(());
    }
    let error = std::io::Error::last_os_error();
    match error.raw_os_error() {
        Some(libc::ENOSYS | libc::EINVAL | libc::EOPNOTSUPP) => fs::hard_link(temp_path, final_path),
        _ => Err(error),
    }
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn publish_local_file(temp_path: &Path, final_path: &Path) -> std::io::Result<()> {
    fs::hard_link(temp_path, final_path)
}

fn finish_resumable_download(
    temp_path: &Path, final_path: &Path, conflict: TransferConflict, checkpoint: impl Fn() -> Result<(), String>,
) -> Result<bool, String> {
    let result = publish_transfer(final_path, conflict, checkpoint, |candidate| {
        match publish_local_file(temp_path, candidate) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists
                || local_entry_exists(candidate).unwrap_or(false) => Err(PublishError::Exists),
            Err(err) => Err(PublishError::Other(error_with_log("Failed to finalize local download file", err))),
        }
    });
    if result.is_ok() {
        let _ = fs::remove_file(temp_path);
    }
    result
}

fn check_transfer_cancelled(stop: &AtomicBool) -> Result<(), String> {
    if stop.load(Ordering::SeqCst) {
        Err("Task cancelled".to_string())
    } else {
        Ok(())
    }
}

fn download_remote_file(
    sftp: &ssh2::Sftp,
    auth: &AuthInfo,
    remote_path: &Path,
    local_path: &Path,
    conflict: TransferConflict,
    transfer: &SftpTransfer<'_>,
    mut progress: impl FnMut(u64, Option<u64>),
) -> Result<Option<u64>, String> {
    transfer.checkpoint()?;
    if matches!(conflict, TransferConflict::Skip) && local_entry_exists(local_path)? {
        return Ok(None);
    }
    let mut remote_file = sftp
        .open(remote_path)
        .map_err(|err| error_with_log("Failed to open remote file", err))?;
    let stat = remote_file
        .stat()
        .or_else(|_| sftp.stat(remote_path))
        .map_err(|err| error_with_log("Failed to get file information", err))?;
    let temp_path = download_temp_path(local_path, auth, remote_path, stat.size, stat.mtime);
    let (mut local_file, resume_offset) = open_resumable_download_file(&temp_path, stat.size, stat.mtime)?;
    if resume_offset > 0 {
        remote_file.seek(SeekFrom::Start(resume_offset))
            .map_err(|err| error_with_log("Failed to seek remote file", err))?;
    }

    let mut transferred = resume_offset;
    progress(transferred, stat.size);
    let mut buffer = [0u8; 65536];
    loop {
        transfer.checkpoint()?;
        let count = remote_file.read(&mut buffer)
            .map_err(|err| error_with_log("Failed to read remote file", err))?;
        if count == 0 {
            break;
        }
        local_file.write_all(&buffer[..count])
            .map_err(|err| error_with_log("Failed to write local file", err))?;
        transferred += count as u64;
        progress(transferred, stat.size);
    }
    transfer.checkpoint()?;
    let latest = remote_file.stat()
        .or_else(|_| sftp.stat(remote_path))
        .map_err(|err| error_with_log("Failed to verify remote file", err))?;
    if stat.size.is_some_and(|size| size != transferred)
        || matches!((stat.size, latest.size), (Some(before), Some(after)) if before != after)
        || matches!((stat.mtime, latest.mtime), (Some(before), Some(after)) if before != after)
    {
        drop(local_file);
        let _ = fs::remove_file(&temp_path);
        return Err("Remote file changed during download".to_string());
    }
    local_file.flush().map_err(|err| error_with_log("Failed to flush local file", err))?;
    drop(local_file);
    transfer.checkpoint()?;
    let published = finish_resumable_download(&temp_path, local_path, conflict, || transfer.checkpoint())?;
    Ok(published.then_some(transferred))
}

fn download_file_background(
    auth: AuthInfo,
    remote_path: String,
    local_path: PathBuf,
    file_name: String,
    window: Window,
    task_id: String,
    control: Arc<SftpTaskControl>,
    conflict: TransferConflict,
) {
    let app_handle = window.app_handle().clone();
    thread::spawn(move || {
        let result = (|| -> Result<Option<u64>, String> {
            let transfer = SftpTransfer { control: &control, session: None, window: &window, task_id: &task_id };
            transfer.checkpoint()?;
            let session = create_session(&auth)?;
            let transfer = transfer.with_session(&session);
            let sftp = session
                .sftp()
                .map_err(|err| error_with_log("Failed to create SFTP session", err))?;
            let mut last_update = None;
            download_remote_file(&sftp, &auth, Path::new(&remote_path), &local_path, conflict, &transfer, |bytes, total| {
                let now = Instant::now();
                if last_update.is_none_or(|previous| now.duration_since(previous) >= Duration::from_millis(150)) {
                    last_update = Some(now);
                    let percent = total.filter(|&size| size > 0)
                        .map_or(0, |size| ((u128::from(bytes) * 100 / u128::from(size)).min(99)) as u8);
                    emit_task_progress(&window, &task_id, "download", &file_name, bytes, total.unwrap_or(0), percent, "downloading");
                }
            })
        })();
        unregister_transfer_from_app(&app_handle, &task_id);
        match result {
            Ok(bytes) => emit_transfer_complete(&window, &task_id, "download", &file_name, bytes.unwrap_or(0), u64::from(bytes.is_none())),
            Err(err) => emit_task_error(&window, &task_id, "download", &file_name, err),
        }
    });
}

#[tauri::command]
fn sftp_download(
    state: State<AppState>,
    window: Window,
    payload: SftpDownloadRequest,
) -> Result<(), String> {
    let local_path = PathBuf::from(&payload.local_path);
    let remote_path = payload.remote_path.clone();

    // Extract file name
    let file_name = Path::new(&remote_path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file")
        .to_string();

    // Get authentication info
    let sessions = state
        .sessions
        .lock()
        .map_err(|err| error_with_log("Failed to lock sessions", err))?;
    let managed = sessions
        .get(&payload.id)
        .ok_or_else(|| error_with_log("SFTP Download failed", "Connection does not exist"))?;
    let auth = managed.auth.clone();
    drop(sessions);

    let task_id = payload.task_id.unwrap_or_default();
    let control = Arc::new(SftpTaskControl::default());
    state.tasks.register_sftp(&task_id, control.clone())?;

    // Execute download in background thread
    download_file_background(auth, remote_path, local_path, file_name, window, task_id, control, payload.conflict);

    Ok(())
}

// Recursively delete remote directory
fn sftp_delete_recursive(
    sftp: &ssh2::Sftp,
    path: &Path,
    window: &Window,
    task_id: &str,
    file_name: &str,
    deleted: &mut u64,
    last_update: &mut Instant,
    stop: &AtomicBool,
) -> Result<(), String> {
    if stop.load(Ordering::SeqCst) {
        return Err("Transfer cancelled".to_string());
    }
    let stat = sftp
        .lstat(path)
        .map_err(|err| error_with_log("Failed to get file information", err))?;

    let is_dir = stat
        .perm
        .map(|perm| perm & 0o170000 == 0o040000)
        .unwrap_or(false);

    if is_dir {
        // Directory: recursively delete contents
        let entries = sftp
            .readdir(path)
            .map_err(|err| error_with_log("Failed to read directory", err))?;

        for (entry_path, _) in entries {
            let name = entry_path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("");
            // Skip . and ..
            if name.is_empty() || name == "." || name == ".." {
                continue;
            }
            sftp_delete_recursive(sftp, &entry_path, window, task_id, file_name, deleted, last_update, stop)?;
        }
        check_transfer_cancelled(stop)?;
        // Delete empty directory
        sftp.rmdir(path)
            .map_err(|err| error_with_log("Failed to delete directory", err))?;
    } else {
        // File: delete directly
        sftp.unlink(path)
            .map_err(|err| error_with_log("Failed to delete file", err))?;
    }
    *deleted += 1;
    if last_update.elapsed() >= Duration::from_millis(200) {
        *last_update = Instant::now();
        emit_task_progress(
            window,
            task_id,
            "delete",
            file_name,
            *deleted,
            0,
            50,
            "deleting",
        );
    }

    Ok(())
}

#[tauri::command]
fn sftp_delete(window: Window, state: State<AppState>, payload: SftpDeleteRequest) -> Result<(), String> {
    let sessions = state
        .sessions
        .lock()
        .map_err(|err| error_with_log("Failed to lock sessions", err))?;
    let managed = sessions
        .get(&payload.id)
        .ok_or_else(|| error_with_log("SFTP delete failed", "Connection does not exist"))?;
    let auth = managed.auth.clone();
    drop(sessions);

    let remote_path = payload.remote_path.clone();
    let task_id = payload.task_id.unwrap_or_default();
    let file_name = Path::new(&remote_path)
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or(&remote_path)
        .to_string();
    let stop = Arc::new(AtomicBool::new(false));
    register_transfer(&state, &task_id, "delete", &file_name, stop.clone())?;
    let app_handle = window.app_handle().clone();

    thread::spawn(move || {
        let result = (|| -> Result<u64, String> {
            check_transfer_cancelled(&stop)?;
            let session = create_session(&auth)?;
            let sftp = session
                .sftp()
                .map_err(|err| error_with_log("Failed to create SFTP session", err))?;
            let mut deleted = 0u64;
            let mut last_update = Instant::now();
            emit_task_progress(&window, &task_id, "delete", &file_name, 0, 0, 0, "deleting");
            sftp_delete_recursive(
                &sftp,
                Path::new(&remote_path),
                &window,
                &task_id,
                &file_name,
                &mut deleted,
                &mut last_update,
                &stop,
            )?;
            Ok(deleted)
        })();

        unregister_transfer_from_app(&app_handle, &task_id);
        match result {
            Ok(deleted) => {
                emit_task_progress(
                    &window,
                    &task_id,
                    "delete",
                    &file_name,
                    deleted,
                    deleted,
                    100,
                    "completed",
                );
            }
            Err(err) => {
                emit_task_error(&window, &task_id, "delete", &file_name, &err);
            }
        }
    });

    Ok(())
}

#[tauri::command]
fn task_cancel(state: State<AppState>, payload: TaskCancelRequest) -> Result<(), String> {
    state
        .tasks
        .cancel(&payload.task_id)
        .map_err(|err| error_with_log("Failed to cancel task", err))
}

#[tauri::command]
fn task_set_paused(state: State<AppState>, payload: TaskPauseRequest) -> Result<(), String> {
    state.tasks.set_sftp_paused(&payload.task_id, payload.paused)
}

#[tauri::command]
async fn sftp_path_info(state: State<'_, AppState>, payload: SftpListRequest) -> Result<SftpItem, String> {
    let auth = session_auth(&state, &payload.id, "Failed to inspect SFTP path")?;
    tauri::async_runtime::spawn_blocking(move || {
        let session = create_session(&auth)?;
        let sftp = session.sftp().map_err(|err| error_with_log("Failed to create SFTP session", err))?;
        let path = Path::new(&payload.path);
        let stat = sftp.lstat(path).map_err(|err| error_with_log("Failed to inspect SFTP path", err))?;
        Ok(SftpItem {
            name: path.file_name().and_then(|name| name.to_str()).unwrap_or(&payload.path).to_string(),
            size: stat.size,
            mtime: stat.mtime,
            mode: stat.perm,
            is_dir: stat.is_dir(),
        })
    })
    .await.map_err(|err| error_with_log("Failed to inspect SFTP path", err))?
}

#[tauri::command]
async fn sftp_set_permissions(state: State<'_, AppState>, payload: SftpPermissionsRequest) -> Result<(), String> {
    if payload.mode > 0o7777 {
        return Err("Invalid SFTP permissions".into());
    }
    let auth = session_auth(&state, &payload.id, "Failed to set SFTP permissions")?;
    tauri::async_runtime::spawn_blocking(move || {
        let session = create_session(&auth)?;
        let sftp = session.sftp().map_err(|err| error_with_log("Failed to create SFTP session", err))?;
        let path = Path::new(&payload.path);
        let current = sftp.lstat(path).map_err(|err| error_with_log("Failed to inspect SFTP path", err))?;
        if !current.is_file() && !current.is_dir() {
            return Err("sftp_permissions_unsupported".into());
        }
        sftp.setstat(path, ssh2::FileStat {
            size: None, uid: None, gid: None, perm: Some(payload.mode), atime: None, mtime: None,
        }).map_err(|err| error_with_log("Failed to set SFTP permissions", err))
    })
    .await.map_err(|err| error_with_log("Failed to set SFTP permissions", err))?
}

#[tauri::command]
async fn sftp_mkdir(state: State<'_, AppState>, payload: SftpMkdirRequest) -> Result<(), String> {
    let auth = session_auth(&state, &payload.id, "SFTP create folder failed")?;
    let remote_path = payload.remote_path;
    tauri::async_runtime::spawn_blocking(move || {
        let session = create_session(&auth)?;
        let sftp = session
            .sftp()
            .map_err(|err| error_with_log("Failed to create SFTP session", err))?;
        sftp.mkdir(Path::new(&remote_path), 0o755)
            .map_err(|err| error_with_log("Failed to create remote folder", err))
    })
    .await
    .map_err(|err| error_with_log("SFTP create folder failed", err))?
}

#[tauri::command]
async fn sftp_rename(state: State<'_, AppState>, payload: SftpRenameRequest) -> Result<(), String> {
    let auth = session_auth(&state, &payload.id, "SFTP rename failed")?;
    let old_path = payload.old_path;
    let new_path = payload.new_path;
    if old_path.trim().is_empty() || new_path.trim().is_empty() {
        return Err("Invalid rename path".to_string());
    }
    if old_path == new_path {
        return Ok(());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let session = create_session(&auth)?;
        let sftp = session
            .sftp()
            .map_err(|err| error_with_log("Failed to create SFTP session", err))?;
        if sftp.lstat(Path::new(&new_path)).is_ok() {
            return Err("A file or folder with that name already exists".to_string());
        }
        sftp.rename(Path::new(&old_path), Path::new(&new_path), Some(ssh2::RenameFlags::empty()))
            .map_err(|err| error_with_log("Failed to rename remote item", err))
    })
    .await
    .map_err(|err| error_with_log("SFTP rename failed", err))?
}

// Read remote file content for online editing
#[tauri::command]
async fn sftp_read_file(state: State<'_, AppState>, payload: SftpReadFileRequest) -> Result<String, String> {
    // Limit file size to avoid memory issues
    const MAX_FILE_SIZE: u64 = 10 * 1024 * 1024; // 10MB
    let auth = session_auth(&state, &payload.id, "SFTP Read failed")?;
    let remote_path = payload.remote_path;
    tauri::async_runtime::spawn_blocking(move || {
        let session = create_session(&auth)?;
        let sftp = session
            .sftp()
            .map_err(|err| error_with_log("Failed to create SFTP session", err))?;
        let remote_path = Path::new(&remote_path);
        let stat = sftp
            .stat(remote_path)
            .map_err(|err| error_with_log("Failed to get file information", err))?;
        let file_size = stat.size.unwrap_or(0);
        if file_size > MAX_FILE_SIZE {
            return Err(format!(
                "File is too large ({:.1}MB), max 10MB supported",
                file_size as f64 / 1024.0 / 1024.0
            ));
        }
        let file = sftp
            .open(remote_path)
            .map_err(|err| error_with_log("Failed to open remote file", err))?;
        let mut content = Vec::new();
        file.take(MAX_FILE_SIZE + 1).read_to_end(&mut content)
            .map_err(|err| error_with_log("Failed to read file content", err))?;
        if content.len() as u64 > MAX_FILE_SIZE {
            return Err("File is too large, max 10MB supported".to_string());
        }
        if content.contains(&0) {
            return Err("sftp_editor_requires_utf8".to_string());
        }
        String::from_utf8(content).map_err(|_| "sftp_editor_requires_utf8".to_string())
    })
    .await
    .map_err(|err| error_with_log("SFTP Read failed", err))?
}

// Write remote file content for online editing
#[tauri::command]
async fn sftp_write_file(state: State<'_, AppState>, payload: SftpWriteFileRequest) -> Result<(), String> {
    let auth = session_auth(&state, &payload.id, "SFTP Write failed")?;
    let remote_path = payload.remote_path;
    let content = payload.content;
    tauri::async_runtime::spawn_blocking(move || {
        let session = create_session(&auth)?;
        let sftp = session
            .sftp()
            .map_err(|err| error_with_log("Failed to create SFTP session", err))?;
        let path = Path::new(&remote_path);
        let mut file = if payload.create_new {
            sftp.open_mode(
                path,
                ssh2::OpenFlags::WRITE | ssh2::OpenFlags::CREATE | ssh2::OpenFlags::EXCLUSIVE,
                0o644,
                ssh2::OpenType::File,
            )
        } else {
            sftp.create(path)
        }
            .map_err(|err| error_with_log("Failed to create remote file", err))?;
        file.write_all(content.as_bytes())
            .map_err(|err| error_with_log("Failed to write file content", err))
    })
    .await
    .map_err(|err| error_with_log("SFTP Write failed", err))?
}

#[allow(clippy::too_many_arguments)]
fn sftp_download_dir_recursive(
    sftp: &ssh2::Sftp,
    auth: &AuthInfo,
    remote_path: &Path,
    local_path: &Path,
    file_name: &str,
    totals: &mut TransferTotals,
    last_update: &mut Instant,
    conflict: TransferConflict,
    transfer: &SftpTransfer<'_>,
) -> Result<(), String> {
    transfer.checkpoint()?;
    if fs::symlink_metadata(local_path).is_ok_and(|metadata| metadata.file_type().is_symlink()) {
        return Err("A local symbolic link is in the download destination".to_string());
    }
    fs::create_dir_all(local_path)
        .map_err(|err| error_with_log("Failed to create local directory", err))?;

    let entries = sftp.readdir(remote_path)
        .map_err(|err| error_with_log("Failed to read remote directory", err))?;
    for (entry_path, stat) in entries {
        transfer.checkpoint()?;
        let Some(name) = entry_path.file_name() else { continue };
        if name == "." || name == ".." {
            continue;
        }
        let local_entry_path = local_path.join(name);
        if stat.is_dir() {
            sftp_download_dir_recursive(
                sftp, auth, &entry_path, &local_entry_path, file_name,
                totals, last_update, conflict, transfer,
            )?;
        } else {
            let bytes_before_file = totals.bytes;
            let downloaded = download_remote_file(sftp, auth, &entry_path, &local_entry_path, conflict, transfer, |bytes, _| {
                if last_update.elapsed() >= Duration::from_millis(200) {
                    *last_update = Instant::now();
                    emit_task_progress(transfer.window, transfer.task_id, "download", file_name, bytes_before_file + bytes, 0, 0, "downloading");
                }
            })?;
            totals.bytes += downloaded.unwrap_or(0);
            totals.skipped += u64::from(downloaded.is_none());
        }
    }
    Ok(())
}

#[tauri::command]
fn sftp_download_dir(
    state: State<AppState>,
    window: Window,
    payload: SftpDownloadDirRequest,
) -> Result<(), String> {
    let local_path = PathBuf::from(&payload.local_path);
    let remote_path_str = payload.remote_path.clone();

    let file_name = Path::new(&remote_path_str)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("folder")
        .to_string();

    let sessions = state
        .sessions
        .lock()
        .map_err(|err| error_with_log("Failed to lock sessions", err))?;
    let managed = sessions
        .get(&payload.id)
        .ok_or_else(|| error_with_log("SFTP Download failed", "Connection does not exist"))?;
    let auth = managed.auth.clone();
    drop(sessions);

    let task_id = payload.task_id.unwrap_or_default();
    let control = Arc::new(SftpTaskControl::default());
    state.tasks.register_sftp(&task_id, control.clone())?;
    let app_handle = window.app_handle().clone();

    thread::spawn(move || {
        let result = (|| -> Result<TransferTotals, String> {
            let transfer = SftpTransfer { control: &control, session: None, window: &window, task_id: &task_id };
            transfer.checkpoint()?;
            let session = create_session(&auth)?;
            let transfer = transfer.with_session(&session);
            let sftp = session
                .sftp()
                .map_err(|err| error_with_log("Failed to create SFTP session", err))?;
            emit_task_progress(
                &window,
                &task_id,
                "download",
                &file_name,
                0,
                0,
                0,
                "preparing",
            );
            let mut totals = TransferTotals::default();
            let mut last_update = Instant::now();
            sftp_download_dir_recursive(
                &sftp,
                &auth,
                Path::new(&remote_path_str),
                &local_path,
                &file_name,
                &mut totals,
                &mut last_update,
                payload.conflict,
                &transfer,
            )?;
            Ok(totals)
        })();

        unregister_transfer_from_app(&app_handle, &task_id);
        match result {
            Ok(totals) => emit_transfer_complete(&window, &task_id, "download", &file_name, totals.bytes, totals.skipped),
            Err(err) => emit_task_error(&window, &task_id, "download", &file_name, err),
        }
    });

    Ok(())
}

#[tauri::command]
fn start_forward(
    state: State<AppState>,
    payload: StartForwardRequest,
) -> Result<ForwardResponse, String> {
    register_forward(state.inner(), payload)
}

fn register_forward(state: &AppState, payload: StartForwardRequest) -> Result<ForwardResponse, String> {
    if payload.local_port == 0 || payload.remote_port == 0 {
        return Err(error_with_log("Port forwarding failed", "Invalid port"));
    }
    if payload.remote_host.is_empty() {
        return Err(error_with_log("Port forwarding failed", "Target host cannot be empty"));
    }

    let sessions = state
        .sessions
        .lock()
        .map_err(|err| error_with_log("Failed to lock sessions", err))?;
    let managed = sessions
        .get(&payload.connection_id)
        .ok_or_else(|| error_with_log("Port forwarding failed", "Connection does not exist"))?;
    let auth = managed.auth.clone();

    let mut forwards = state
        .forwards
        .lock()
        .map_err(|err| error_with_log("Failed to lock forwards", err))?;
    if forwards.contains_key(&payload.id) {
        return Err(error_with_log("Port forwarding failed", "Forward rule already exists"));
    }

    let listener = TcpListener::bind(("127.0.0.1", payload.local_port))
        .map_err(|err| error_with_log("Failed to listen on local port", err))?;
    listener
        .set_nonblocking(true)
        .map_err(|err| error_with_log("Failed to set listener non-blocking", err))?;
    let stop = Arc::new(AtomicBool::new(false));
    let join = start_forward_thread(
        stop.clone(),
        auth,
        listener,
        payload.local_port,
        payload.remote_host.clone(),
        payload.remote_port,
    );
    forwards.insert(
        payload.id.clone(),
        ForwardHandle {
            stop,
            join: Some(join),
            connection_id: payload.connection_id,
        },
    );

    Ok(ForwardResponse {
        id: payload.id,
        status: "Started".into(),
    })
}

#[tauri::command]
fn stop_forward(state: State<AppState>, payload: StopForwardRequest) -> Result<(), String> {
    let mut forwards = state
        .forwards
        .lock()
        .map_err(|err| error_with_log("Failed to lock forwards", err))?;
    if let Some(handle) = forwards.remove(&payload.id) {
        stop_forward_handles(vec![handle]);
    }
    Ok(())
}

#[tauri::command]
async fn open_shell(
    window: Window,
    state: State<'_, AppState>,
    payload: ShellOpenRequest,
) -> Result<(), String> {
    let (cols, rows) = (payload.cols, payload.rows);
    if cols == 0 || rows == 0 {
        return Err(error_with_log("Failed to open terminal", "Invalid terminal size"));
    }
    let managed = {
        let sessions = state
            .sessions
            .lock()
            .map_err(|err| error_with_log("Failed to lock sessions", err))?;
        sessions
            .get(&payload.id)
            .cloned()
            .ok_or_else(|| error_with_log("Failed to open terminal", "Connection does not exist"))?
    };

    let shell_auth = managed.auth.clone();
    let recovery = payload.recovery;
    let (session, channel) = tauri::async_runtime::spawn_blocking(move || -> Result<_, String> {
        let session = if recovery {
            create_session_once(&shell_auth).map_err(|err| {
                if is_retryable_session_error(&err) { format!("connection_disconnected: {err}") } else { err }
            })?
        } else {
            create_session(&shell_auth)?
        };
        let mut channel = session
            .channel_session()
            .map_err(|err| shell_transport_error("Failed to create terminal channel", err))?;
        channel
            .request_pty("xterm", None, Some((cols.into(), rows.into(), 0, 0)))
            .map_err(|err| shell_transport_error("Failed to request PTY", err))?;
        channel
            .shell()
            .map_err(|err| shell_transport_error("Failed to start remote shell", err))?;
        session.set_blocking(false);
        Ok((session, channel))
    })
    .await
    .map_err(|err| error_with_log("Failed to open terminal", err))??;

    let sessions = state
        .sessions
        .lock()
        .map_err(|err| error_with_log("Failed to lock sessions", err))?;
    if !sessions.get(&payload.id).is_some_and(|current| Arc::ptr_eq(current, &managed)) {
        return Err(error_with_log("Failed to open terminal", "Connection does not exist"));
    }
    let mut shells = state
        .shells
        .lock()
        .map_err(|err| error_with_log("Failed to lock terminals", err))?;
    if shells.contains_key(&payload.id) {
        return Err(error_with_log("Failed to open terminal", "Terminal is already open"));
    }

    let stop = Arc::new(AtomicBool::new(false));
    let shell_id = payload.id.clone();
    let (join, tx) = start_shell_thread(
        window.app_handle().clone(),
        window.label().to_string(),
        stop.clone(),
        session.clone(),
        channel,
        payload,
    );
    shells.insert(
        shell_id,
        ShellHandle {
            session,
            tx,
            stop,
            join: Some(join),
        },
    );
    Ok(())
}

#[tauri::command]
fn send_shell_input(state: State<AppState>, payload: ShellInputRequest) -> Result<(), String> {
    let shells = state
        .shells
        .lock()
        .map_err(|err| error_with_log("Failed to lock terminals", err))?;
    let handle = shells
        .get(&payload.id)
        .ok_or_else(|| error_with_log("Failed to send terminal input", "Terminal is not open"))?;
    handle
        .tx
        .send(ShellMessage::Input(payload.data))
        .map_err(|err| error_with_log("Failed to send terminal input", err))
}

#[tauri::command]
fn set_shell_encoding(state: State<AppState>, payload: ShellEncodingRequest) -> Result<(), String> {
    let shells = state
        .shells
        .lock()
        .map_err(|err| error_with_log("Failed to lock terminals", err))?;
    let handle = shells
        .get(&payload.id)
        .ok_or_else(|| error_with_log("Failed to set encoding", "Terminal is not open"))?;
    handle
        .tx
        .send(ShellMessage::SetEncoding(payload.encoding))
        .map_err(|err| error_with_log("Failed to set encoding", err))?;
    Ok(())
}

#[tauri::command]
fn set_shell_size(state: State<AppState>, payload: ShellResizeRequest) -> Result<(), String> {
    if payload.cols == 0 || payload.rows == 0 {
        return Err(error_with_log("Failed to resize terminal", "Invalid terminal size"));
    }
    let shells = state
        .shells
        .lock()
        .map_err(|err| error_with_log("Failed to lock terminals", err))?;
    let handle = shells
        .get(&payload.id)
        .ok_or_else(|| error_with_log("Failed to resize terminal", "Terminal is not open"))?;
    handle
        .tx
        .send(ShellMessage::Resize {
            cols: payload.cols,
            rows: payload.rows,
        })
        .map_err(|err| error_with_log("Failed to resize terminal", err))
}

#[derive(Debug, PartialEq, Eq)]
enum InstallerKind {
    Exe,
    Msi,
    Unsupported,
}

fn installer_kind(path: &Path) -> InstallerKind {
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match extension.as_str() {
        "exe" => InstallerKind::Exe,
        "msi" => InstallerKind::Msi,
        _ => InstallerKind::Unsupported,
    }
}

/// 在文件管理器中选中该文件（用于无法自动安装的包）
fn reveal_in_folder(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        // explorer /select 需要 Windows 风格的反斜杠路径
        let target = path.display().to_string().replace('/', "\\");
        std::process::Command::new("explorer")
            .arg(format!("/select,{target}"))
            .spawn()
            .map_err(|err| error_with_log("Failed to open containing folder", err))?;
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .args(["-R", &path.display().to_string()])
            .spawn()
            .map_err(|err| error_with_log("Failed to open containing folder", err))?;
        return Ok(());
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let folder = path.parent().unwrap_or(path);
        std::process::Command::new("xdg-open")
            .arg(folder)
            .spawn()
            .map_err(|err| error_with_log("Failed to open containing folder", err))?;
        return Ok(());
    }
    #[allow(unreachable_code)]
    Err("Unsupported platform".to_string())
}

/// 启动安装包。返回 Err 表示「这个包不能自动安装」或启动失败。
///
/// 关键：**绝不使用 `cmd /C start` 或 ShellExecute 去「打开」文件**。
/// 那条路会走 Windows 的文件关联查找，遇到没有扩展名 / 未关联的类型就会
/// 弹出「你要如何打开这个文件？」的「选择打开方式」对话框 —— 这正是此前的线上问题。
/// 这里只按扩展名直接调用可执行体，遇到不认识的类型就明确失败，交给上层提示并定位文件。
fn open_installer(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    let mut command = match installer_kind(path) {
        InstallerKind::Exe => std::process::Command::new(path),
        InstallerKind::Msi => {
            let mut command = std::process::Command::new("msiexec");
            command.arg("/i").arg(path);
            command
        }
        InstallerKind::Unsupported => return Err("not-an-installer".into()),
    };
    #[cfg(target_os = "macos")]
    let mut command = { let mut command = std::process::Command::new("open"); command.arg(path); command };
    #[cfg(target_os = "linux")]
    let mut command = { let mut command = std::process::Command::new("xdg-open"); command.arg(path); command };
    #[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
    return command.spawn().map(|_| ()).map_err(|err| error_with_log("Failed to open update installer", err));
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    Err("not-an-installer".into())
}

/// 在文件管理器中定位一个已下载的文件
#[tauri::command]
fn reveal_path(path: String) -> Result<(), String> {
    if path.trim().is_empty() {
        return Err("Empty path".to_string());
    }
    reveal_in_folder(Path::new(&path))
}

#[tauri::command]
async fn download_update_package(
    window: Window,
    state: State<'_, AppState>,
    payload: UpdateDownloadRequest,
) -> Result<UpdateInstallResult, String> {
    let task_id = payload.task_id.unwrap_or_default();
    let task_name = format!("LightXTerm {}", payload.version);
    let stop = Arc::new(AtomicBool::new(false));
    register_transfer(&state, &task_id, "update", &task_name, stop.clone())?;

    let app_handle = window.app_handle().clone();
    let task_id_for_worker = task_id.clone();
    let task_name_for_worker = task_name.clone();
    let window_for_worker = window.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let release = github_update::latest_release()?;
        let release = github_update::newer_release(release)?.ok_or("No newer GitHub release found")?;
        let version = release.version()?.to_string();
        if version != payload.version {
            return Err("The GitHub release changed. Check for updates again.".into());
        }
        let asset = release.installer().ok_or("No verified installer for this platform")?;
        let expected_digest = asset.sha256().ok_or("GitHub asset has no SHA-256 digest")?;
        let target_dir = tempfile::Builder::new().prefix("lightxterm-update-").tempdir()
            .map_err(|err| error_with_log("Update download failed", err))?;

        let client = reqwest::blocking::Client::builder()
            .https_only(true)
            .timeout(Duration::from_secs(600))
            .build()
            .map_err(|err| error_with_log("Update download failed", err))?;
        let mut response = client
            .get(&asset.browser_download_url)
            .send()
            .map_err(|err| error_with_log("Update download failed", err))?;
        if !response.status().is_success() {
            return Err(error_with_log(
                "Update download failed",
                format!("HTTP {}", response.status()),
            ));
        }

        let file_name = asset.name.clone();
        let target_path = target_dir.path().join(&file_name);
        let total = asset.size;
        let mut file = tempfile::NamedTempFile::new_in(target_dir.path())
            .map_err(|err| error_with_log("Update download failed", err))?;
        let mut digest = Sha256::new();
        let mut buffer = [0u8; 65536];
        let mut downloaded = 0u64;
        let mut last_percent = 0u8;

        loop {
            if stop.load(Ordering::SeqCst) {
                return Err("Task cancelled".to_string());
            }
            let read_bytes = response
                .read(&mut buffer)
                .map_err(|err| error_with_log("Update download failed", err))?;
            if read_bytes == 0 {
                break;
            }
            file.write_all(&buffer[..read_bytes])
                .map_err(|err| error_with_log("Update download failed", err))?;
            digest.update(&buffer[..read_bytes]);
            downloaded += read_bytes as u64;
            if downloaded > total {
                return Err("GitHub update size mismatch".into());
            }

            let percent = if total > 0 {
                std::cmp::min(100, ((downloaded * 100) / total) as u8)
            } else {
                0
            };
            if percent != last_percent {
                last_percent = percent;
                emit_task_progress(
                    &window_for_worker,
                    &task_id_for_worker,
                    "update",
                    &task_name_for_worker,
                    downloaded,
                    total,
                    percent,
                    "downloading",
                );
            }
        }
        file.flush()
            .map_err(|err| error_with_log("Update download failed", err))?;
        if downloaded != total || !hex::encode(digest.finalize()).eq_ignore_ascii_case(expected_digest) {
            return Err("GitHub update checksum or size mismatch".into());
        }
        if stop.load(Ordering::SeqCst) {
            return Err("Task cancelled".into());
        }
        file.persist(&target_path).map_err(|err| error_with_log("Update download failed", err))?;
        let _ = target_dir.keep();

        let path_text = target_path.display().to_string();
        emit_task_progress(
            &window_for_worker,
            &task_id_for_worker,
            "update",
            &task_name_for_worker,
            downloaded,
            if total > 0 { total } else { downloaded },
            100,
            "completed",
        );

        // 交给安装器；不认识的类型不算下载失败 —— 文件已经下好了，
        // 只是需要用户手动处理，这里把情况如实报给前端。
        let (launched, message) = match open_installer(&target_path) {
            Ok(()) => (true, String::new()),
            Err(err) if err == "not-an-installer" => {
                // 顺带在文件管理器里选中它，省得用户自己找
                let _ = reveal_in_folder(&target_path);
                (
                    false,
                    format!(
                        "Downloaded, but \"{file_name}\" is not an installer this app can run automatically"
                    ),
                )
            }
            Err(err) => (false, err),
        };

        Ok(UpdateInstallResult {
            path: path_text,
            file_name,
            launched,
            message,
        })
    })
    .await
    .map_err(|err| error_with_log("Update download failed", err))
    .and_then(|result| result);
    unregister_transfer_from_app(&app_handle, &task_id);
    if let Err(err) = &result {
        emit_task_error(&window, &task_id, "update", &task_name, err);
    }
    result
}

// ===== ~/.ssh/config 导入 =====

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigHost {
    alias: String,
    host_name: Option<String>,
    user: Option<String>,
    port: Option<u16>,
    identity_file: Option<String>,
    certificate_file: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigResult {
    path: String,
    exists: bool,
    hosts: Vec<SshConfigHost>,
    /// 未能展开的 Include 指令数量（本版本不展开 Include）
    include_count: usize,
}

/// 拆一行 ssh_config 指令：支持 `Key Value` 与 `Key=Value` 两种写法
fn split_directive(line: &str) -> Option<(&str, &str)> {
    let idx = line.find(|c: char| c.is_whitespace() || c == '=')?;
    let key = &line[..idx];
    let value = line[idx..].trim_start_matches(|c: char| c.is_whitespace() || c == '=');
    if key.is_empty() {
        return None;
    }
    Some((key, value.trim()))
}

/// 只保留字面量别名：`*`、`?`、`!` 等通配块无法直接建连接，跳过
fn literal_alias(patterns: &str) -> Option<String> {
    patterns
        .split_whitespace()
        .find(|p| !p.contains('*') && !p.contains('?') && !p.starts_with('!'))
        .map(|p| p.to_string())
}

/// 解析 ssh_config 文本。取每个 Host 块的第一个字面量别名，
/// 指令按 ssh 语义「先出现者生效」。
fn parse_ssh_config(content: &str) -> (Vec<SshConfigHost>, usize) {
    let mut hosts: Vec<SshConfigHost> = Vec::new();
    let mut current: Option<SshConfigHost> = None;
    let mut include_count = 0usize;

    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((key, value)) = split_directive(line) else {
            continue;
        };

        match key.to_ascii_lowercase().as_str() {
            "host" => {
                if let Some(host) = current.take() {
                    hosts.push(host);
                }
                current = literal_alias(value).map(|alias| SshConfigHost {
                    alias,
                    host_name: None,
                    user: None,
                    port: None,
                    identity_file: None,
                    certificate_file: None,
                });
            }
            "hostname" => {
                if let Some(host) = current.as_mut() {
                    if host.host_name.is_none() && !value.is_empty() {
                        host.host_name = Some(value.to_string());
                    }
                }
            }
            "user" => {
                if let Some(host) = current.as_mut() {
                    if host.user.is_none() && !value.is_empty() {
                        host.user = Some(value.to_string());
                    }
                }
            }
            "port" => {
                if let Some(host) = current.as_mut() {
                    if host.port.is_none() {
                        host.port = value.parse::<u16>().ok();
                    }
                }
            }
            "identityfile" => {
                if let Some(host) = current.as_mut() {
                    if host.identity_file.is_none() && !value.is_empty() {
                        host.identity_file = Some(value.to_string());
                    }
                }
            }
            "certificatefile" => {
                if let Some(host) = current.as_mut() {
                    if host.certificate_file.is_none() && !value.is_empty() {
                        host.certificate_file = Some(value.trim_matches('"').to_string());
                    }
                }
            }
            "include" => include_count += 1,
            _ => {}
        }
    }

    if let Some(host) = current.take() {
        hosts.push(host);
    }

    (hosts, include_count)
}

fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        env::var_os("USERPROFILE").map(PathBuf::from)
    }
    #[cfg(not(windows))]
    {
        env::var_os("HOME").map(PathBuf::from)
    }
}

/// 把 IdentityFile 里的 `~` 展开成真实主目录路径
fn expand_home(value: &str) -> String {
    if let Some(rest) = value.strip_prefix("~/") {
        if let Some(home) = home_dir() {
            return home.join(rest).to_string_lossy().to_string();
        }
    }
    value.to_string()
}

fn ssh_config_path() -> Option<PathBuf> {
    home_dir().map(|home| home.join(".ssh").join("config"))
}

#[tauri::command]
fn read_ssh_config() -> Result<SshConfigResult, String> {
    let path = ssh_config_path().ok_or_else(|| "Cannot locate home directory".to_string())?;
    let display = path.to_string_lossy().to_string();

    if !path.exists() {
        return Ok(SshConfigResult {
            path: display,
            exists: false,
            hosts: Vec::new(),
            include_count: 0,
        });
    }

    let content = fs::read_to_string(&path)
        .map_err(|err| error_with_log("Failed to read ssh config", err))?;
    let (mut hosts, include_count) = parse_ssh_config(&content);

    for host in hosts.iter_mut() {
        if let Some(identity) = host.identity_file.take() {
            host.identity_file = Some(expand_home(&identity));
        }
        if let Some(certificate) = host.certificate_file.take() {
            host.certificate_file = Some(expand_home(&certificate));
        }
    }

    Ok(SshConfigResult {
        path: display,
        exists: true,
        hosts,
        include_count,
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![
            connect_ssh,
            disconnect_ssh,
            ssh_mcp::start_ssh_mcp,
            ssh_mcp::rebind_ssh_mcp,
            ssh_mcp::stop_ssh_mcp,
            sftp_list,
            sftp_workspace::sftp_list_local,
            sftp_workspace::sftp_sync_preview,
            classify_local_uploads,
            sftp_upload,
            sftp_upload_dir,
            sftp_download,
            sftp_download_dir,
            sftp_delete,
            task_cancel,
            task_set_paused,
            sftp_mkdir,
            sftp_path_info,
            sftp_set_permissions,
            sftp_rename,
            sftp_read_file,
            sftp_write_file,
            start_forward,
            stop_forward,
            open_shell,
            send_shell_input,
            set_shell_encoding,
            set_shell_size,
            github_update::check_github_update,
            download_update_package,
            reveal_path,
            read_ssh_config,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shell_decoder_preserves_split_multibyte_characters() {
        let expected = "\x1b[42m中文\x1b[0m\r\n";
        for encoding in [encoding_rs::UTF_8, encoding_rs::GBK] {
            let (bytes, _, had_errors) = encoding.encode(expected);
            assert!(!had_errors);
            let mut decoder = encoding.new_decoder();
            let mut actual = String::new();
            for chunk in bytes.chunks(1) {
                actual.push_str(&decode_shell_output(&mut decoder, chunk, false));
            }
            actual.push_str(&decode_shell_output(&mut decoder, &[], true));
            assert_eq!(actual, expected);
        }
    }

    #[test]
    #[ignore = "requires the local SSH authentication fixture"]
    fn ssh_auth_loopback() {
        let root = PathBuf::from(env::var_os("LIGHTXTERM_SSH_TEST_FIXTURE").unwrap());
        let port = fs::read_to_string(root.join("port")).unwrap().trim().parse().unwrap();
        let host = "127.0.0.1".to_string();
        let transport = open_ssh_transport(&host, port, None).unwrap();
        assert!(!transport.authenticated());
        let expected_host_key = Some(read_host_key(&transport).unwrap());
        drop(transport);

        let mut auth = AuthInfo {
            host,
            port,
            user: "keyuser".into(),
            auth_type: "cert".into(),
            password: None,
            private_key_path: Some(root.join("plain-fixture-key").to_string_lossy().into_owned()),
            certificate_path: None,
            expected_host_key,
            jump_host: None,
        };
        let session = create_session(&auth).expect("plain Ed25519 login");
        assert!(session.authenticated());
        assert!(session.sftp().is_ok());
        let mut channel = session.channel_session().unwrap();
        channel.request_pty("xterm", None, None).unwrap();
        channel.shell().unwrap();
        let mut output = String::new();
        channel.read_to_string(&mut output).unwrap();
        assert!(output.contains("fixture-shell"));

        auth.private_key_path = Some(root.join("fixture.pem").to_string_lossy().into_owned());
        assert!(create_session(&auth).expect("PEM RSA login").authenticated());

        auth.private_key_path = Some(root.join("私钥 有口令").to_string_lossy().into_owned());
        assert!(matches!(create_session(&auth), Err(error) if error == "ssh_key_passphrase_required"));
        auth.password = Some("incorrect-fixture".into());
        assert!(matches!(create_session(&auth), Err(error) if error == "ssh_key_passphrase_invalid"));
        auth.password = Some("fixture-only-passphrase".into());
        assert!(create_session(&auth).expect("encrypted Ed25519 login").authenticated());

        auth.user = "certuser".into();
        auth.password = None;
        auth.private_key_path = Some(root.join("cert-fixture-key").to_string_lossy().into_owned());
        auth.certificate_path = Some(root.join("explicit-cert.pub").to_string_lossy().into_owned());
        assert!(create_session(&auth).expect("explicit user certificate").authenticated());
        auth.certificate_path = None;
        assert!(create_session(&auth).expect("adjacent user certificate").authenticated());
        auth.private_key_path = Some(root.join("cert-fixture-key-cert.pub").to_string_lossy().into_owned());
        assert!(create_session(&auth).expect("legacy certificate selection").authenticated());

        auth.private_key_path = Some(root.join("私钥 有口令").to_string_lossy().into_owned());
        auth.certificate_path = Some(root.join("encrypted-cert.pub").to_string_lossy().into_owned());
        auth.password = Some("incorrect-fixture".into());
        assert!(matches!(create_session(&auth), Err(error) if error == "ssh_key_passphrase_invalid"));
        auth.password = Some("fixture-only-passphrase".into());
        assert!(create_session(&auth).expect("encrypted key with user certificate").authenticated());

        auth.password = None;
        auth.private_key_path = Some(root.join("fixture.pem").to_string_lossy().into_owned());
        auth.certificate_path = Some(root.join("rsa-cert.pub").to_string_lossy().into_owned());
        assert!(create_session(&auth).expect("RSA user certificate").authenticated());

        auth.user = "passworduser".into();
        auth.auth_type = "password".into();
        auth.password = Some("fixture-only-password".into());
        assert!(create_session(&auth).expect("password login").authenticated());
        ssh_mcp::check_loopback_tools(auth.clone(), &root);
        auth.expected_host_key = Some("incorrect-host-key".into());
        assert!(matches!(create_session(&auth), Err(error) if error == "ssh_host_key_changed"));
    }

    #[test]
    fn shell_failure_releases_its_forwarded_port() {
        let state = AppState::default();
        let auth = AuthInfo {
            host: "127.0.0.1".into(),
            port: 22,
            user: "test".into(),
            auth_type: "password".into(),
            password: None,
            private_key_path: None,
            certificate_path: None,
            expected_host_key: None,
            jump_host: None,
        };
        state.sessions.lock().unwrap().insert(
            "failed".into(),
            Arc::new(ManagedSession { auth: auth.clone() }),
        );
        state.sessions.lock().unwrap().insert(
            "other".into(),
            Arc::new(ManagedSession { auth }),
        );
        let shell_stop = Arc::new(AtomicBool::new(false));
        let (tx, _rx) = std::sync::mpsc::channel();
        state.shells.lock().unwrap().insert(
            "failed".into(),
            ShellHandle { session: Session::new().unwrap(), tx, stop: shell_stop.clone(), join: None },
        );

        let occupied = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let local_port = occupied.local_addr().unwrap().port();
        let request = |id: &str, connection_id: &str| StartForwardRequest {
            id: id.into(),
            connection_id: connection_id.into(),
            local_port,
            remote_host: "127.0.0.1".into(),
            remote_port: 80,
        };
        assert!(register_forward(&state, request("old", "failed")).is_err());
        assert!(state.forwards.lock().unwrap().is_empty());
        drop(occupied);
        register_forward(&state, request("old", "failed")).unwrap();

        let stale_stop = Arc::new(AtomicBool::new(false));
        assert!(!end_ssh_session(&state, "failed", Some(&stale_stop)).unwrap());
        assert!(state.forwards.lock().unwrap().contains_key("old"));

        assert!(end_ssh_session(&state, "failed", Some(&shell_stop)).unwrap());
        assert!(state.shells.lock().unwrap().is_empty());
        assert!(state.forwards.lock().unwrap().is_empty());
        assert!(register_forward(&state, request("old", "failed")).is_err());
        register_forward(&state, request("new", "other")).unwrap();
        end_ssh_session(&state, "other", None).unwrap();
    }

    fn host(alias: &str, host_name: Option<&str>, user: Option<&str>, port: Option<u16>) -> SshConfigHost {
        SshConfigHost {
            alias: alias.to_string(),
            host_name: host_name.map(|v| v.to_string()),
            user: user.map(|v| v.to_string()),
            port,
            identity_file: None,
            certificate_file: None,
        }
    }

    #[test]
    fn parses_basic_host_block() {
        let config = "\
Host prod
    HostName 10.0.0.1
    User root
    Port 2222
    IdentityFile ~/.ssh/id_ed25519
    CertificateFile \"~/.ssh/id_ed25519-cert.pub\"
";
        let (hosts, includes) = parse_ssh_config(config);
        assert_eq!(includes, 0);
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].alias, "prod");
        assert_eq!(hosts[0].host_name.as_deref(), Some("10.0.0.1"));
        assert_eq!(hosts[0].user.as_deref(), Some("root"));
        assert_eq!(hosts[0].port, Some(2222));
        assert_eq!(hosts[0].identity_file.as_deref(), Some("~/.ssh/id_ed25519"));
        assert_eq!(hosts[0].certificate_file.as_deref(), Some("~/.ssh/id_ed25519-cert.pub"));
    }

    #[test]
    fn ignores_comments_and_blank_lines() {
        let config = "\
# leading comment

Host a
    # inline comment
    HostName 1.1.1.1

";
        let (hosts, _) = parse_ssh_config(config);
        assert_eq!(hosts, vec![host("a", Some("1.1.1.1"), None, None)]);
    }

    #[test]
    fn skips_wildcard_only_blocks() {
        let config = "\
Host *
    User fallback

Host real
    HostName 2.2.2.2
";
        let (hosts, _) = parse_ssh_config(config);
        assert_eq!(hosts, vec![host("real", Some("2.2.2.2"), None, None)]);
    }

    #[test]
    fn picks_first_literal_alias_from_multi_pattern_host() {
        let config = "\
Host *.example.com real-alias other
    HostName 3.3.3.3
";
        let (hosts, _) = parse_ssh_config(config);
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].alias, "real-alias");
    }

    #[test]
    fn supports_equals_separator_and_case_insensitive_keys() {
        let config = "\
HOST eq
    HOSTNAME=4.4.4.4
    user=deploy
    PORT=2200
";
        let (hosts, _) = parse_ssh_config(config);
        assert_eq!(hosts, vec![host("eq", Some("4.4.4.4"), Some("deploy"), Some(2200))]);
    }

    #[test]
    fn first_value_wins_per_key() {
        let config = "\
Host dup
    User first
    User second
    Port 1111
    Port 2222
";
        let (hosts, _) = parse_ssh_config(config);
        assert_eq!(hosts[0].user.as_deref(), Some("first"));
        assert_eq!(hosts[0].port, Some(1111));
    }

    #[test]
    fn ignores_invalid_port() {
        let config = "\
Host badport
    Port not-a-number
";
        let (hosts, _) = parse_ssh_config(config);
        assert_eq!(hosts[0].port, None);
    }

    #[test]
    fn counts_include_directives() {
        let config = "\
Include ~/.ssh/config.d/*

Host after
    HostName 5.5.5.5
";
        let (hosts, includes) = parse_ssh_config(config);
        assert_eq!(includes, 1);
        assert_eq!(hosts, vec![host("after", Some("5.5.5.5"), None, None)]);
    }

    #[test]
    fn directives_before_any_host_are_ignored() {
        let config = "\
User root
HostName 9.9.9.9

Host later
    HostName 6.6.6.6
";
        let (hosts, _) = parse_ssh_config(config);
        assert_eq!(hosts, vec![host("later", Some("6.6.6.6"), None, None)]);
    }

    // ===== 更新包文件名与类型判定 =====

    #[test]
    fn classifies_installer_kind() {
        assert_eq!(installer_kind(Path::new("a/setup.exe")), InstallerKind::Exe);
        assert_eq!(installer_kind(Path::new("a/SETUP.EXE")), InstallerKind::Exe);
        assert_eq!(installer_kind(Path::new("a/app.msi")), InstallerKind::Msi);
        // 关键回归：没有扩展名的包绝不能被当成可执行安装器，
        // 否则会走文件关联并弹出「选择打开方式」
        assert_eq!(installer_kind(Path::new("a/download")), InstallerKind::Unsupported);
        assert_eq!(installer_kind(Path::new("a/pkg.zip")), InstallerKind::Unsupported);
        assert_eq!(installer_kind(Path::new("a/pkg.7z")), InstallerKind::Unsupported);
    }

    // ===== 目录上传的字节统计 =====

    fn unique_temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!("lightxterm-test-{tag}-{nanos}"))
    }

    #[test]
    fn download_resumes_only_for_matching_source() {
        let root = unique_temp_dir("download");
        fs::create_dir(&root).unwrap();
        let destination = root.join("report.txt");
        let remote = Path::new("/reports/report.txt");
        let mut auth = AuthInfo {
            host: "server-one".into(),
            port: 22,
            user: "admin".into(),
            auth_type: "password".into(),
            password: None,
            private_key_path: None,
            certificate_path: None,
            expected_host_key: None,
            jump_host: None,
        };
        let part = download_temp_path(&destination, &auth, remote, Some(8), Some(1));
        fs::write(&part, b"half").unwrap();
        let (file, offset) = open_resumable_download_file(&part, Some(8), Some(1)).unwrap();
        assert_eq!(offset, 4);
        drop(file);

        assert_ne!(part, download_temp_path(&destination, &auth, remote, Some(8), Some(2)));
        auth.host = "server-two".into();
        let other = download_temp_path(&destination, &auth, remote, Some(8), Some(1));
        assert_ne!(part, other);
        let (file, offset) = open_resumable_download_file(&other, Some(8), Some(1)).unwrap();
        assert_eq!(offset, 0);
        drop(file);
        fs::remove_file(&other).unwrap();

        fs::write(&destination, b"original").unwrap();
        let continue_transfer = || Ok(());
        let empty_destination = root.join("missing-source.txt");
        assert!(finish_resumable_download(&other, &empty_destination, TransferConflict::Skip, continue_transfer).is_err());
        assert!(!finish_resumable_download(&part, &destination, TransferConflict::Skip, continue_transfer).unwrap());
        assert_eq!(fs::read(&destination).unwrap(), b"original");
        fs::write(&part, b"half").unwrap();
        assert!(finish_resumable_download(&part, &destination, TransferConflict::KeepBoth, continue_transfer).unwrap());
        assert_eq!(fs::read(&destination).unwrap(), b"original");
        let copy = root.join("report (2).txt");
        assert_eq!(fs::read(&copy).unwrap(), b"half");
        assert!(!part.exists());
        fs::remove_file(copy).unwrap();
        fs::remove_file(&destination).unwrap();
        fs::remove_dir(root).unwrap();
    }

    #[test]
    fn sums_local_directory_bytes_recursively() {
        let root = unique_temp_dir("dirtotal");
        let nested = root.join("sub").join("deeper");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(root.join("a.bin"), vec![0u8; 100]).unwrap();
        std::fs::write(root.join("sub").join("b.bin"), vec![0u8; 250]).unwrap();
        std::fs::write(nested.join("c.bin"), vec![0u8; 7]).unwrap();

        // 100 + 250 + 7 = 357，必须递归统计，否则进度条百分比会算错
        assert_eq!(local_dir_total_bytes(&root, &|| Ok(())).unwrap(), 357);
        assert!(local_dir_total_bytes(&root, &|| Err("Task cancelled".into())).is_err());

        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn local_dir_total_bytes_handles_missing_path() {
        let missing = unique_temp_dir("missing");
        assert_eq!(local_dir_total_bytes(&missing, &|| Ok(())).unwrap(), 0);
    }

    #[test]
    fn local_dir_total_bytes_ignores_empty_dirs() {
        let root = unique_temp_dir("emptydir");
        std::fs::create_dir_all(root.join("a").join("b")).unwrap();
        assert_eq!(local_dir_total_bytes(&root, &|| Ok(())).unwrap(), 0);
        std::fs::remove_dir_all(&root).ok();
    }
}
