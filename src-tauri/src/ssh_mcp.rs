use crate::{
    close_sftp_file, decode_output, error_with_log, finish_resumable_download, local_entry_exists,
    poll_ssh, remote_entry_checked, upload_file_contents, AppState, TransferConflict,
};
#[cfg(test)]
use crate::{create_session_once, AuthInfo};
use axum::{
    extract::{Path as HttpPath, State as HttpState},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    io::{Read, Write},
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex, Weak,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::Emitter;
use tokio::{
    net::TcpListener,
    sync::{oneshot, Semaphore},
};

const PROTOCOL_VERSION: &str = "2025-11-25";
const SUPPORTED_VERSIONS: &[&str] = &["2025-03-26", "2025-06-18", PROTOCOL_VERSION];
const OUTPUT_LIMIT: usize = 256 * 1024;
const COMMAND_TIMEOUT: Duration = Duration::from_secs(60);
const MCP_PORT: u16 = 47643;
static NEXT_ACTIVITY_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Serialize)]
struct Activity {
    id: u64,
    tool: &'static str,
    started_at: u64,
    status: &'static str,
    bytes: Option<u64>,
    exit_code: Option<i64>,
    error: Option<String>,
}

pub(super) struct Server {
    url: String,
    token: String,
    endpoint: Arc<Endpoint>,
}

#[derive(Clone)]
struct Connection {
    id: String,
    session: ssh2::Session,
    stopped: Arc<AtomicBool>,
    slots: Arc<Semaphore>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.endpoint.stopped.store(true, Ordering::Release);
    }
}

#[derive(serde::Deserialize)]
pub(super) struct Permissions {
    exec: bool,
    upload: bool,
    download: bool,
}

impl Permissions {
    fn allows(&self, name: &str) -> bool {
        match name {
            "ssh_exec" => self.exec,
            "sftp_upload" => self.upload,
            "sftp_download" => self.download,
            _ => false,
        }
    }
}

struct Endpoint {
    permissions: Permissions,
    connection: Mutex<Option<Connection>>,
    encoding: String,
    stopped: AtomicBool,
    report: Box<dyn Fn(Activity) + Send + Sync>,
}

#[derive(Clone)]
struct HttpRouter {
    host: String,
    servers: Weak<Mutex<HashMap<String, Server>>>,
}

pub(super) struct Listener {
    host: String,
    _shutdown: oneshot::Sender<()>,
}

impl Listener {
    async fn bind(state: &AppState) -> Result<Self, String> {
        let listener = TcpListener::bind(("127.0.0.1", MCP_PORT))
            .await
            .map_err(|err| {
                error_with_log(&format!("Failed to start MCP on 127.0.0.1:{MCP_PORT}"), err)
            })?;
        let host = format!("127.0.0.1:{MCP_PORT}");
        let router = Router::new()
            .route("/mcp/{token}", post(handle_request))
            .with_state(HttpRouter {
                host: host.clone(),
                servers: Arc::downgrade(&state.mcp_servers),
            });
        let (shutdown, closed) = oneshot::channel();
        tauri::async_runtime::spawn(async move {
            let _ = axum::serve(listener, router)
                .with_graceful_shutdown(async {
                    let _ = closed.await;
                })
                .await;
        });
        Ok(Self {
            host,
            _shutdown: shutdown,
        })
    }
}

fn register_server(
    servers: &mut HashMap<String, Server>,
    host: &str,
    tab_id: String,
    connection: Connection,
    encoding: String,
    permissions: Permissions,
    report: impl Fn(Activity) + Send + Sync + 'static,
) -> Result<String, String> {
    if let Some(server) = servers.get(&tab_id) {
        return Ok(server.url.clone());
    }
    let token = loop {
        let mut random = [0u8; 6];
        getrandom::fill(&mut random)
            .map_err(|err| error_with_log("Failed to create MCP access token", err))?;
        let token = URL_SAFE_NO_PAD.encode(random);
        if !servers.values().any(|server| server.token == token) {
            break token;
        }
    };
    let url = format!("http://{host}/mcp/{token}");
    servers.insert(
        tab_id,
        Server {
            token,
            url: url.clone(),
            endpoint: Arc::new(Endpoint {
                permissions,
                connection: Mutex::new(Some(connection)),
                encoding,
                stopped: AtomicBool::new(false),
                report: Box::new(report),
            }),
        },
    );
    Ok(url)
}

#[tauri::command]
pub(super) async fn start_ssh_mcp(
    state: tauri::State<'_, AppState>,
    window: tauri::Window,
    id: String,
    tab_id: String,
    encoding: String,
    permissions: Permissions,
) -> Result<String, String> {
    if encoding_rs::Encoding::for_label(encoding.as_bytes()).is_none() {
        return Err("Unsupported SSH encoding".into());
    }
    let session = state
        .sessions
        .lock()
        .map_err(|_| "Failed to lock SSH sessions")?
        .get(&id)
        .cloned()
        .ok_or("SSH session is disconnected")?;
    let (transport, shell_stop) = {
        let shells = state
            .shells
            .lock()
            .map_err(|_| "Failed to lock SSH terminals")?;
        let shell = shells.get(&id).ok_or("SSH session is disconnected")?;
        (shell.session.clone(), shell.stop.clone())
    };
    let activity_session = tab_id.clone();
    let connection = Connection {
        id: id.clone(),
        session: transport,
        stopped: shell_stop.clone(),
        slots: Arc::new(Semaphore::new(1)),
    };
    let listener = state
        .mcp_listener
        .get_or_try_init(|| Listener::bind(&state))
        .await?;
    let report = move |activity| {
        let _ = window.emit_to(
            window.label(),
            "ssh_mcp_activity",
            json!({
                "session_id": activity_session,
                "activity": activity
            }),
        );
    };
    // Keep the same lock order as end_ssh_session and recheck after binding.
    let sessions = state
        .sessions
        .lock()
        .map_err(|_| "Failed to lock SSH sessions")?;
    let shells = state
        .shells
        .lock()
        .map_err(|_| "Failed to lock SSH terminals")?;
    if !sessions
        .get(&id)
        .is_some_and(|current| Arc::ptr_eq(current, &session))
        || !shells
            .get(&id)
            .is_some_and(|shell| Arc::ptr_eq(&shell.stop, &shell_stop))
    {
        return Err("SSH session is disconnected".into());
    }
    let mut servers = state
        .mcp_servers
        .lock()
        .map_err(|_| "Failed to lock SSH MCP services")?;
    register_server(
        &mut servers,
        &listener.host,
        tab_id,
        connection,
        encoding,
        permissions,
        report,
    )
}

#[tauri::command]
pub(super) fn rebind_ssh_mcp(
    state: tauri::State<'_, AppState>,
    id: String,
    tab_id: String,
) -> Result<(), String> {
    rebind_server(&state, &id, &tab_id)
}

fn rebind_server(state: &AppState, id: &str, tab_id: &str) -> Result<(), String> {
    let shells = state
        .shells
        .lock()
        .map_err(|_| "Failed to lock SSH terminals")?;
    let servers = state
        .mcp_servers
        .lock()
        .map_err(|_| "Failed to lock SSH MCP services")?;
    let Some(server) = servers.get(tab_id) else {
        return Ok(());
    };
    let shell = shells
        .get(id)
        .filter(|shell| !shell.stop.load(Ordering::Acquire))
        .ok_or("connection_disconnected: SSH terminal is disconnected")?;
    *server
        .endpoint
        .connection
        .lock()
        .map_err(|_| "Failed to lock MCP SSH connection")? = Some(Connection {
        id: id.into(),
        session: shell.session.clone(),
        stopped: shell.stop.clone(),
        slots: Arc::new(Semaphore::new(1)),
    });
    Ok(())
}

pub(super) fn detach_connection(state: &AppState, id: &str) -> Result<(), String> {
    let servers = state
        .mcp_servers
        .lock()
        .map_err(|_| "Failed to lock SSH MCP services")?;
    for server in servers.values() {
        let mut connection = server
            .endpoint
            .connection
            .lock()
            .map_err(|_| "Failed to lock MCP SSH connection")?;
        if connection
            .as_ref()
            .is_some_and(|connection| connection.id == id)
        {
            *connection = None;
        }
    }
    Ok(())
}

pub(super) fn stop_server(state: &AppState, id: &str) -> Result<(), String> {
    state
        .mcp_servers
        .lock()
        .map_err(|_| "Failed to lock SSH MCP services")?
        .remove(id);
    Ok(())
}

#[tauri::command]
pub(super) fn stop_ssh_mcp(state: tauri::State<'_, AppState>, id: String) -> Result<(), String> {
    stop_server(&state, &id)
}

#[derive(Deserialize)]
#[serde(tag = "name", content = "arguments", rename_all = "snake_case")]
enum Tool {
    SshExec {
        command: String,
    },
    SftpUpload {
        remote_path: String,
        local_path: String,
    },
    SftpDownload {
        remote_path: String,
        local_path: String,
    },
}

impl Tool {
    fn name(&self) -> &'static str {
        match self {
            Self::SshExec { .. } => "ssh_exec",
            Self::SftpUpload { .. } => "sftp_upload",
            Self::SftpDownload { .. } => "sftp_download",
        }
    }
}

fn tool_list(permissions: &Permissions) -> Value {
    let mut list = json!({"tools": [
        {
            "name": "ssh_exec",
            "description": "Run a command through this tab's authenticated SSH connection on a separate non-interactive channel. The command starts from the account's default directory. Returns combined output, exit_code, and whether the output was truncated.",
            "inputSchema": {"type": "object", "properties": {"command": {"type": "string", "minLength": 1}}, "required": ["command"]}
        },
        {
            "name": "sftp_upload",
            "description": "Stream a file from an absolute path on the LightXTerm machine to a remote path via SFTP. The destination directory must exist. An existing destination is preserved.",
            "inputSchema": {"type": "object", "properties": {"remote_path": {"type": "string"}, "local_path": {"type": "string"}}, "required": ["remote_path", "local_path"]}
        },
        {
            "name": "sftp_download",
            "description": "Stream a remote file via SFTP to an absolute path on the LightXTerm machine. The destination directory must exist. An existing destination is preserved.",
            "inputSchema": {"type": "object", "properties": {"remote_path": {"type": "string"}, "local_path": {"type": "string"}}, "required": ["remote_path", "local_path"]}
        }
    ]});
    if let Some(tools) = list["tools"].as_array_mut() {
        tools.retain(|tool| permissions.allows(tool["name"].as_str().unwrap_or_default()));
    }
    list
}

async fn handle_request(
    HttpState(router): HttpState<HttpRouter>,
    HttpPath(token): HttpPath<String>,
    headers: HeaderMap,
    input: Result<Json<Value>, axum::extract::rejection::JsonRejection>,
) -> Response {
    if headers.contains_key(header::ORIGIN)
        || headers
            .get(header::HOST)
            .and_then(|value| value.to_str().ok())
            != Some(router.host.as_str())
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let endpoint = router.servers.upgrade().and_then(|servers| {
        servers
            .lock()
            .ok()?
            .values()
            .find(|server| server.token == token)
            .map(|server| server.endpoint.clone())
    });
    let Some(endpoint) = endpoint.filter(|endpoint| !endpoint.stopped.load(Ordering::Acquire))
    else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if let Some(version) = headers.get("mcp-protocol-version") {
        if !version
            .to_str()
            .is_ok_and(|version| SUPPORTED_VERSIONS.contains(&version))
        {
            return StatusCode::BAD_REQUEST.into_response();
        }
    }
    let Json(request) = match input {
        Ok(request) => request,
        Err(error) if error.status() == StatusCode::BAD_REQUEST => {
            return rpc_error(Value::Null, -32700, "Invalid JSON");
        }
        Err(error) => return error.into_response(),
    };
    let id = request.get("id").cloned();
    let method = request["method"].as_str();
    if request["jsonrpc"] != "2.0"
        || method.is_none()
        || id
            .as_ref()
            .is_some_and(|id| !id.is_number() && !id.is_string())
    {
        return rpc_error(Value::Null, -32600, "Invalid JSON-RPC request");
    }
    let Some(id) = id else {
        return StatusCode::ACCEPTED.into_response();
    };
    let result = match method {
        Some("initialize") => {
            let version = request["params"]["protocolVersion"]
                .as_str()
                .filter(|version| SUPPORTED_VERSIONS.contains(version))
                .unwrap_or(PROTOCOL_VERSION);
            json!({
                "protocolVersion": version,
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "lightxterm-ssh", "version": env!("CARGO_PKG_VERSION")}
            })
        }
        Some("ping") => json!({}),
        Some("tools/list") => tool_list(&endpoint.permissions),
        Some("tools/call") => {
            let Ok(tool) = serde_json::from_value::<Tool>(request["params"].clone()) else {
                return rpc_error(id, -32602, "Unknown tool or invalid arguments");
            };
            match call_tool(endpoint, tool).await {
                Ok(data) => json!({
                    "content": [{"type": "text", "text": data.to_string()}],
                    "structuredContent": data
                }),
                Err(error) => {
                    json!({"content": [{"type": "text", "text": error}], "isError": true})
                }
            }
        }
        _ => return rpc_error(id, -32601, "Method not found"),
    };
    Json(json!({"jsonrpc": "2.0", "id": id, "result": result})).into_response()
}

fn rpc_error(id: Value, code: i32, message: &str) -> Response {
    Json(json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}}))
        .into_response()
}

async fn call_tool(endpoint: Arc<Endpoint>, tool: Tool) -> Result<Value, String> {
    if !endpoint.permissions.allows(tool.name()) {
        return Err("Tool disabled for this SSH tab".into());
    }
    let connection = endpoint
        .connection
        .lock()
        .map_err(|_| "Failed to lock MCP SSH connection")?
        .clone()
        .ok_or("SSH is disconnected; retry after the tab reconnects")?;
    let permit = connection
        .slots
        .clone()
        .try_acquire_owned()
        .map_err(|_| "This SSH tab is already processing an MCP tool call")?;
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        let mut activity = Activity {
            id: NEXT_ACTIVITY_ID.fetch_add(1, Ordering::Relaxed),
            tool: tool.name(),
            started_at: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
            status: "running",
            bytes: None,
            exit_code: None,
            error: None,
        };
        (endpoint.report)(activity.clone());
        let result = run_tool(&endpoint, &connection, tool);
        match &result {
            Ok(data) => {
                activity.bytes = data["bytes"].as_u64();
                activity.exit_code = data["exit_code"].as_i64();
                activity.status = if activity.exit_code.is_some_and(|code| code != 0) {
                    "failed"
                } else {
                    "completed"
                };
            }
            Err(_) => {
                activity.status = "failed";
            }
        }
        (endpoint.report)(activity);
        result
    })
    .await
    .map_err(|err| error_with_log("SSH MCP task failed", err))?
}

fn run_tool(endpoint: &Endpoint, connection: &Connection, tool: Tool) -> Result<Value, String> {
    let checkpoint = || {
        if endpoint.stopped.load(Ordering::Acquire) {
            Err("SSH MCP endpoint closed".to_string())
        } else if connection.stopped.load(Ordering::Acquire) {
            Err("SSH is disconnected; retry after the tab reconnects".to_string())
        } else {
            Ok(())
        }
    };
    checkpoint()?;
    match tool {
        Tool::SshExec { command } => {
            let deadline = Instant::now() + COMMAND_TIMEOUT;
            execute(&connection.session, &command, &endpoint.encoding, || {
                checkpoint()?;
                if Instant::now() >= deadline {
                    return Err("SSH MCP operation timed out".into());
                }
                Ok(())
            })
        }
        Tool::SftpUpload {
            remote_path,
            local_path,
        } => transfer_file(
            &connection.session,
            &local_path,
            &remote_path,
            upload_from_local,
            checkpoint,
        ),
        Tool::SftpDownload {
            remote_path,
            local_path,
        } => transfer_file(
            &connection.session,
            &local_path,
            &remote_path,
            download_to_local,
            checkpoint,
        ),
    }
}

fn transfer_file(
    session: &ssh2::Session,
    local_path: &str,
    remote_path: &str,
    transfer: impl FnOnce(
        &ssh2::Sftp,
        &Path,
        &Path,
        &dyn Fn() -> Result<(), String>,
    ) -> Result<u64, String>,
    checkpoint: impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    let local = Path::new(local_path);
    let remote = Path::new(remote_path);
    if !local.is_absolute() || local.file_name().is_none() {
        return Err("Expected an absolute local file path".into());
    }
    if remote.file_name().is_none() {
        return Err("Expected a remote file path".into());
    }
    let mut sftp = poll_ssh(&checkpoint, "Failed to open SFTP", || session.sftp())?;
    let result = transfer(&sftp, local, remote, &checkpoint);
    let _ = poll_ssh(&|| Ok(()), "Failed to close SFTP channel", || {
        sftp.shutdown()
    });
    let bytes = result?;
    Ok(json!({"remote_path": remote_path, "local_path": local_path, "bytes": bytes}))
}

fn upload_from_local(
    sftp: &ssh2::Sftp,
    local: &Path,
    remote: &Path,
    checkpoint: &dyn Fn() -> Result<(), String>,
) -> Result<u64, String> {
    if remote_entry_checked(sftp, remote, checkpoint)?.is_some() {
        return Err("Remote destination already exists".into());
    }
    let metadata =
        fs::metadata(local).map_err(|err| error_with_log("Failed to inspect local file", err))?;
    if !metadata.is_file() {
        return Err("Expected a regular local file".into());
    }
    let source =
        fs::File::open(local).map_err(|err| error_with_log("Failed to open local file", err))?;
    let mut bytes = 0;
    if !upload_file_contents(
        sftp,
        source,
        remote,
        TransferConflict::Skip,
        checkpoint,
        checkpoint,
        |count| bytes += count,
    )? {
        return Err("Remote destination already exists".into());
    }
    Ok(bytes)
}

fn download_to_local(
    sftp: &ssh2::Sftp,
    local: &Path,
    remote: &Path,
    checkpoint: &dyn Fn() -> Result<(), String>,
) -> Result<u64, String> {
    if local_entry_exists(local)? {
        return Err("Local destination already exists".into());
    }
    let stat = poll_ssh(checkpoint, "Failed to inspect remote file", || {
        sftp.stat(remote)
    })?;
    if !stat.is_file() {
        return Err("Expected a regular remote file".into());
    }
    let parent = local
        .parent()
        .ok_or("Local destination has no parent directory")?;
    let mut staged = tempfile::Builder::new()
        .prefix(".lightxterm-")
        .suffix(".download")
        .tempfile_in(parent)
        .map_err(|err| error_with_log("Failed to create temporary local download", err))?;
    let mut source = poll_ssh(checkpoint, "Failed to open remote file", || {
        sftp.open(remote)
    })?;
    let result = (|| {
        let mut bytes = 0u64;
        let mut buffer = [0; 65536];
        loop {
            let count = poll_ssh(checkpoint, "Failed to read remote file", || {
                source.read(&mut buffer)
            })?;
            if count == 0 {
                break;
            }
            staged
                .write_all(&buffer[..count])
                .map_err(|err| error_with_log("Failed to write local file", err))?;
            bytes += count as u64;
        }
        let latest = poll_ssh(checkpoint, "Failed to verify remote file", || source.stat())?;
        if stat.size.is_some_and(|size| size != bytes)
            || matches!((stat.size, latest.size), (Some(before), Some(after)) if before != after)
            || matches!((stat.mtime, latest.mtime), (Some(before), Some(after)) if before != after)
        {
            return Err("Remote file changed during download".into());
        }
        Ok(bytes)
    })();
    let bytes = close_sftp_file(&mut source, result)?;
    staged
        .flush()
        .map_err(|err| error_with_log("Failed to flush local file", err))?;
    let staged_path = staged.into_temp_path();
    if !finish_resumable_download(&staged_path, local, TransferConflict::Skip, checkpoint)? {
        return Err("Local destination already exists".into());
    }
    Ok(bytes)
}

fn execute(
    session: &ssh2::Session,
    command: &str,
    encoding: &str,
    checkpoint: impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    if command.trim().is_empty() || command.as_bytes().contains(&0) {
        return Err("Expected a nonempty command".into());
    }
    let mut channel = poll_ssh(&checkpoint, "Failed to open SSH command channel", || {
        session.channel_session()
    })?;
    let result = (|| {
        poll_ssh(&checkpoint, "Failed to combine SSH output streams", || {
            channel.handle_extended_data(ssh2::ExtendedData::Merge)
        })?;
        poll_ssh(&checkpoint, "Failed to execute SSH command", || {
            channel.exec(command)
        })?;
        poll_ssh(&checkpoint, "Failed to close SSH command input", || {
            channel.send_eof()
        })?;
        let mut output = Vec::new();
        let mut buffer = [0; 8192];
        let mut truncated = false;
        loop {
            let count = poll_ssh(&checkpoint, "Failed to read SSH command output", || {
                channel.read(&mut buffer)
            })?;
            if count == 0 {
                break;
            }
            let kept = count.min(OUTPUT_LIMIT - output.len());
            output.extend_from_slice(&buffer[..kept]);
            truncated |= kept < count;
        }
        poll_ssh(
            &checkpoint,
            "Failed to wait for SSH command completion",
            || channel.wait_close(),
        )?;
        let exit_code = channel
            .exit_status()
            .map_err(|err| error_with_log("Failed to get SSH exit status", err))?;
        let output = decode_output(&output, encoding)?;
        Ok(json!({"output": output, "exit_code": exit_code, "truncated": truncated}))
    })();
    if result.is_err() {
        let deadline = Instant::now() + Duration::from_millis(250);
        let _ = poll_ssh(
            &|| {
                if Instant::now() >= deadline {
                    return Err("SSH command channel close timed out".into());
                }
                Ok(())
            },
            "Failed to close SSH command channel",
            || channel.close(),
        );
    }
    result
}

#[cfg(test)]
pub(super) fn check_loopback_tools(auth: AuthInfo, root: &Path) {
    use std::io::{BufRead, BufReader};

    let state = AppState::default();
    let transport = create_session_once(&auth).unwrap();
    let mut terminal = transport.channel_session().unwrap();
    terminal
        .request_pty("lightxterm-mcp-fixture", None, None)
        .unwrap();
    terminal.shell().unwrap();
    let mut peer_port = String::new();
    BufReader::new(&mut terminal)
        .read_line(&mut peer_port)
        .unwrap();
    let peer_port: u16 = peer_port.trim().parse().unwrap();
    transport.set_blocking(false);
    let stopped = Arc::new(AtomicBool::new(false));
    let listener = tauri::async_runtime::block_on(Listener::bind(&state)).unwrap();
    let start = |id: &str, report| {
        let connection = Connection {
            id: id.into(),
            session: transport.clone(),
            stopped: stopped.clone(),
            slots: Arc::new(Semaphore::new(1)),
        };
        register_server(
            &mut state.mcp_servers.lock().unwrap(),
            &listener.host,
            id.into(),
            connection,
            "utf-8".into(),
            Permissions { exec: id == "fixture", upload: true, download: true },
            report,
        )
        .unwrap()
    };
    let activities = Arc::new(std::sync::Mutex::new(Vec::<Activity>::new()));
    let records = activities.clone();
    let url = start(
        "fixture",
        Box::new(move |activity| records.lock().unwrap().push(activity))
            as Box<dyn Fn(Activity) + Send + Sync>,
    );
    let other = start("other", Box::new(|_| {}));
    assert_ne!(url, other);
    for address in [&url, &other] {
        let prefix = format!("http://127.0.0.1:{MCP_PORT}/mcp/");
        let suffix = address.strip_prefix(&prefix).unwrap();
        assert_eq!(suffix.len(), 8);
        assert_eq!(URL_SAFE_NO_PAD.decode(suffix).unwrap().len(), 6);
    }
    let (tx, _rx) = std::sync::mpsc::channel();
    state.shells.lock().unwrap().insert(
        "fixture".into(),
        crate::ShellHandle {
            session: transport.clone(),
            tx,
            stop: stopped.clone(),
            join: None,
        },
    );

    let client = reqwest::blocking::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(30))
        .build()
        .unwrap();
    let post = |url: &str, message: Value| {
        client
            .post(url)
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream")
            .body(message.to_string())
    };
    let denied = post(&other, json!({
        "jsonrpc":"2.0", "id":1, "method":"tools/call",
        "params":{"name":"ssh_exec","arguments":{"command":"echo denied"}}
    })).send().unwrap().text().unwrap();
    assert!(denied.contains("Tool disabled"));
    let available = post(&other, json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}))
        .send().unwrap().text().unwrap();
    assert!(!available.contains("ssh_exec") && available.contains("sftp_upload"));
    let ping = json!({"jsonrpc":"2.0","id":1,"method":"ping"});
    assert_eq!(
        post(&url, ping.clone())
            .header("Origin", "https://example.invalid")
            .send()
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        post(&format!("{url}-invalid"), ping.clone())
            .send()
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );

    let request = |method: &str, params: Value| -> Value {
        let response = post(
            &url,
            json!({"jsonrpc":"2.0","id":1,"method":method,"params":params}),
        )
        .send()
        .unwrap()
        .error_for_status()
        .unwrap();
        serde_json::from_str(&response.text().unwrap()).unwrap()
    };
    let initialized = request("initialize", json!({"protocolVersion":PROTOCOL_VERSION}));
    assert_eq!(initialized["result"]["protocolVersion"], PROTOCOL_VERSION);
    assert_eq!(
        request("tools/list", json!({}))["result"]["tools"]
            .as_array()
            .unwrap()
            .len(),
        3
    );

    let call = |name: &str, arguments: Value| {
        request("tools/call", json!({"name":name,"arguments":arguments}))
    };
    let command = call("ssh_exec", json!({"command":"lightxterm-mcp-fixture"}));
    assert_eq!(
        command["result"]["structuredContent"]["exit_code"], 7,
        "{command}"
    );
    let output = command["result"]["structuredContent"]["output"]
        .as_str()
        .unwrap();
    assert!(
        output.contains(&format!("fixture-stdout:{peer_port}"))
            && output.contains("fixture-stderr")
    );
    let peer_log = root.join("sftp-peers");
    let previous_channels = fs::read_to_string(&peer_log).unwrap().lines().count();
    let files = tempfile::tempdir().unwrap();
    let source = files.path().join("本地 source.bin");
    let destination = files.path().join("本地 destination.bin");
    let size = 8 * 1024 * 1024 + 37;
    let content: Vec<u8> = (0..size).map(|index| (index % 251) as u8).collect();
    fs::write(&source, &content).unwrap();
    let upload = json!({"remote_path":"/mcp-fixture.bin","local_path":source});
    let uploaded = call("sftp_upload", upload.clone());
    assert_eq!(
        uploaded["result"]["structuredContent"]["bytes"], size,
        "{uploaded}"
    );
    assert_eq!(call("sftp_upload", upload)["result"]["isError"], true);
    let download = json!({"remote_path":"/mcp-fixture.bin","local_path":destination});
    let downloaded = call("sftp_download", download.clone());
    assert_eq!(
        downloaded["result"]["structuredContent"]["bytes"], size,
        "{downloaded}"
    );
    assert_eq!(fs::read(&destination).unwrap(), content);
    assert_eq!(call("sftp_download", download)["result"]["isError"], true);
    assert_eq!(fs::read_dir(files.path()).unwrap().count(), 2);
    let peer_log = fs::read_to_string(peer_log).unwrap();
    let peers: Vec<_> = peer_log.lines().skip(previous_channels).collect();
    assert!(peers.len() >= 2);
    assert!(peers
        .iter()
        .all(|peer| peer.parse::<u16>() == Ok(peer_port)));

    let deadline = Instant::now() + Duration::from_secs(5);
    let checkpoint = || {
        if Instant::now() < deadline {
            Ok(())
        } else {
            Err("PTY test timed out".into())
        }
    };
    let input = b"continue\n";
    assert_eq!(
        poll_ssh(&checkpoint, "Send PTY input", || terminal.write(input)).unwrap(),
        input.len()
    );
    let mut output = Vec::new();
    let mut buffer = [0u8; 128];
    loop {
        let count = poll_ssh(&checkpoint, "Read PTY output", || {
            terminal.read(&mut buffer)
        })
        .unwrap();
        if count == 0 {
            break;
        }
        output.extend_from_slice(&buffer[..count]);
    }
    assert!(String::from_utf8(output)
        .unwrap()
        .contains("fixture-pty-still-open"));
    let records = activities.lock().unwrap();
    assert!(records
        .iter()
        .any(|item| item.tool == "sftp_upload" && item.status == "running"));
    assert!(records.iter().any(|item| item.tool == "sftp_download"
        && item.status == "completed"
        && item.bytes == Some(size)));
    assert!(records
        .iter()
        .any(|item| item.tool == "ssh_exec" && item.exit_code == Some(7)));
    drop(records);

    crate::end_ssh_session(&state, "fixture", Some(&stopped)).unwrap();
    assert_eq!(
        post(&url, ping.clone()).send().unwrap().status(),
        StatusCode::OK
    );
    let offline = call("ssh_exec", json!({"command":"lightxterm-mcp-fixture"}));
    assert_eq!(offline["result"]["isError"], true);
    assert!(offline["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("reconnects"));

    let replacement = create_session_once(&auth).unwrap();
    replacement.set_blocking(false);
    let (tx, _rx) = std::sync::mpsc::channel();
    state.shells.lock().unwrap().insert(
        "replacement".into(),
        crate::ShellHandle {
            session: replacement,
            tx,
            stop: Arc::new(AtomicBool::new(false)),
            join: None,
        },
    );
    rebind_server(&state, "replacement", "fixture").unwrap();
    let recovered = call("ssh_exec", json!({"command":"lightxterm-mcp-fixture"}));
    assert_eq!(
        recovered["result"]["structuredContent"]["exit_code"], 7,
        "{recovered}"
    );
    let output = recovered["result"]["structuredContent"]["output"]
        .as_str()
        .unwrap();
    assert!(
        output.contains("fixture-stdout:")
            && !output.contains(&format!("fixture-stdout:{peer_port}\n"))
    );

    stop_server(&state, "fixture").unwrap();
    assert!(post(&url, ping.clone())
        .send()
        .map_or(true, |response| response.status() == StatusCode::NOT_FOUND));
    assert_eq!(post(&other, ping).send().unwrap().status(), StatusCode::OK);
}
